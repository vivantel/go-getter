// S7 of docs/plans/single-run-flow.md: approving a plan prints and records one start sheet and is the one act that lets a run start; a shape the
// sheet did not list is denied, queued and its step skipped, and a repeat no longer stops the run; the always-human set stays denied; any actor
// may end a run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { evaluatePreTool } from '../src/hook.mjs';
import { activeRun } from '../src/runs/record.mjs';
import { approvalStatus } from '../src/plan-approval.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'compiler/bin/go-getter.mjs');
const GATE = 'builtin:gate-command classes=irreversible,outward free=\\"\\" grantable=\\"git-push, pr-create, pr-merge, pr-close, comment-post\\"';
const step = (id, extra = '') => `### ${id} Step ${id} — [ ]\nClass: implement · Effort: low · Needs: none · Check: \`true\`\nScope: src/\n${extra}Do: x${id}.\nDone-when: x${id}.\n`;
const PLAN = `# P — plan\n\n**Status legend**: x\n**Default**: squash merges\n\n${step('1', 'Grants: comment-post\n')}\n${step('2')}\n${step('3', 'Human: sign off the design\n')}`;

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-sheet-')));
  const dir = path.join(base, 'proj');
  for (const rel of ['docs/guardrails', 'docs/plans', 'docs/decisions']) mkdirSync(path.join(dir, rel), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PLAN);
  writeFileSync(path.join(dir, 'docs/guardrails/gated.md'), `---\nid: gated\ntitle: gated\nstatus: active\ndate: 2026-10-05\ntags: [guardrail]\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: "gated"\n      run: "${GATE}"\n---\n\n## Guardrail\n\nAsk.\n`);
  writeFileSync(path.join(dir, 'docs/decisions/0001-g.md'), '---\nid: 0001-g\ntitle: g\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  run-grants: git-push, pr-create\n---\n\n## Decision\n\nx\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  symlinkSync(cli, path.join(base, 'go-getter'));
  const saved = { PATH: process.env.PATH, GO_GETTER_HOME: process.env.GO_GETTER_HOME };
  process.env.PATH = `${base}${path.delimiter}${saved.PATH}`;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return {
    dir, plan: path.join(dir, 'docs/plans/p.md'),
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: process.env, encoding: 'utf8' }),
    ask: (command, host = 'claude-code') => evaluatePreTool(dir, { tool_name: 'Bash', tool_input: { command } }, host),
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('plan approve prints the start sheet and records it with the approval', () => {
  const s = setup();
  try {
    const r = s.cli('plan', 'approve', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /start sheet/i);
    assert.match(r.stdout, /command shapes: git-push, pr-create, comment-post/);
    assert.match(r.stdout, /long-lead owner actions: 3 \(sign off the design\)/);
    assert.match(r.stdout, /defaults to confirm: squash merges/);
    assert.match(r.stdout, /caps: 8 hours/);
    assert.match(r.stdout, /delivery: per-phase/);
    assert.match(r.stdout, /empty-run: none/);
    assert.match(r.stdout, /plan run/, 'it says what starts the run');
    const sheet = approvalStatus(s.plan).entry.sheet;
    assert.deepEqual(sheet.shapes, ['git-push', 'pr-create', 'comment-post']);
    assert.equal(sheet.delivery, 'per-phase');
  } finally { s.cleanup(); }
});

test('one approval starts the run: the grants are the sheet\'s, no --grant, and a changed Grants line needs approving again', () => {
  const s = setup();
  try {
    assert.equal(s.ask('go-getter plan run docs/plans/p.md').deny, true, 'an agent cannot start a plan nobody approved');
    s.cli('plan', 'approve', 'docs/plans/p.md');
    assert.equal(s.ask('go-getter plan run docs/plans/p.md').deny, false, 'the one approval is enough');
    const r = s.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(activeRun(s.dir).grants.sort(), ['comment-post', 'git-push', 'pr-create']);
    s.cli('plan', 'stop');
    writeFileSync(s.plan, readFileSync(s.plan, 'utf8').replace('Grants: comment-post', 'Grants: comment-post, pr-merge'));
    assert.match(s.cli('plan', 'run', 'docs/plans/p.md').stdout, /plan-unapproved/, 'a wider Grants line is a different plan');
  } finally { s.cleanup(); }
});

test('a shape the sheet did not list is denied, queued and its step skipped; a repeat does not stop the run', () => {
  const s = setup();
  try {
    s.cli('plan', 'approve', 'docs/plans/p.md');
    s.cli('plan', 'run', 'docs/plans/p.md');
    const first = s.ask('gh pr merge 5 --squash');
    assert.equal(first.deny, true);
    assert.notEqual(first.ask, true, 'it does not ask a person in the middle of a run');
    assert.match(first.reason, /start sheet/);
    const items = JSON.parse(s.cli('plan', 'queue', 'list', '--json').stdout);
    assert.equal(items.length, 1);
    assert.equal(items[0].class, 'default');
    assert.equal(items[0].shape, 'pr-merge');
    assert.equal(items[0].recommendation, 'skip');
    assert.ok(activeRun(s.dir).counters.skipped['1'], 'step 1 is skipped');
    assert.equal(s.ask('gh pr merge 6 --squash').deny, true);
    assert.equal(JSON.parse(s.cli('plan', 'queue', 'list', '--json').stdout).length, 1, 'the same shape is queued once');
    const next = s.cli('plan', 'run', '--json');
    assert.equal(next.status, 0, next.stdout);
    assert.equal(JSON.parse(next.stdout).step.id, '2', 'the run goes on with another step');
    // a person grants the shape: the step is back
    const id = items[0].id;
    assert.equal(s.cli('plan', 'queue', 'answer', id, 'grant').status, 0);
    assert.ok(activeRun(s.dir).grants.includes('pr-merge'));
    assert.equal(JSON.parse(s.cli('plan', 'run', '--json').stdout).step.id, '1');
  } finally { s.cleanup(); }
});

test('the always-human set is still refused, and is never queued as a grantable shape', () => {
  const s = setup();
  try {
    s.cli('plan', 'approve', 'docs/plans/p.md');
    s.cli('plan', 'run', 'docs/plans/p.md');
    // on a host whose hook cannot ask, as in run-limits.test.mjs
    for (const c of ['git push --force origin main', 'gh release create v1', 'npm publish']) assert.equal(s.ask(c, 'codex').deny, true, c);
    assert.equal(JSON.parse(s.cli('plan', 'queue', 'list', '--json').stdout).filter((i) => i.shape).length, 0);
  } finally { s.cleanup(); }
});

test('any actor may end a run: an agent\'s plan stop and run end are allowed', () => {
  const s = setup();
  try {
    s.cli('plan', 'approve', 'docs/plans/p.md');
    s.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(s.ask('go-getter plan stop').deny, false);
    assert.equal(s.ask('go-getter run end').deny, false);
    assert.equal(s.cli('plan', 'stop').status, 0);
    assert.equal(activeRun(s.dir), null);
  } finally { s.cleanup(); }
});
