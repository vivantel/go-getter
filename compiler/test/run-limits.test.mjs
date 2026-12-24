// What a run never grants and how it scopes tracker writes (decision 0130 items 4 and 5, step 3 of the autonomous-run plan).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { evaluatePreTool } from '../src/hook.mjs';
import { startRun, noteCall } from '../src/runs/record.mjs';
import { nextInRun } from '../src/runs/next.mjs';
import { contextSize } from '../src/routing/delegate.mjs';
import { runsFile } from '../src/runs/record.mjs';
import { addShape } from '../src/secrets/approvals.mjs';
import { shapeAllowance } from '../src/runs/shapes.mjs';
import { gateEntries, nativeRules, matchGated, APPROVABLE } from '../src/gate.mjs';
import { loadCapabilities } from '../src/capabilities.mjs';
import { installGh } from './support/gh-stub.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'compiler/bin/go-getter.mjs');
const PLAN = (n) => `# P — plan\n\n**Status legend**: x\n\n${[1, 2, 3].map((i) => `### ${i} Step ${i} — [ ]\nIssue: #${100 + i}\nClass: implement · Effort: low · Needs: none · Check: \`true\`\nDo: x.\nDone-when: x.\n`).join('\n')}`;
const GATE = 'builtin:gate-command classes=irreversible,outward free=\\"\\" grantable=\\"git-push, pr-create, pr-merge, pr-close, comment-post\\"';
const TRACKER = 'builtin:gate-command classes=\\"\\" go-getter=\\"plan issue create,plan issue comment,plan issue close\\"';

// Everything a run must leave to a human, with a command that does it. Reset, rebase, branch delete and worktree removal are
// not here: they stop only in an unsafe repository state (gate-state.test.mjs).
const ALWAYS_HUMAN = {
  'git-push-force': 'git push --force origin main',
  'git-push-delete': 'git push origin :old',
  'git-filter-branch': 'git filter-repo --path a',
  'git-tag-delete': 'git tag -d v1',
  'release-create': 'gh release create v1',
  'package-publish': 'npm publish',
  'repo-settings': 'gh repo edit --default-branch dev',
};
const SETTINGS = ['gh secret set TOKEN', 'gh repo delete o/r --yes', 'gh api -X PUT repos/o/r/branches/main/protection', 'gh api repos/o/r/rulesets -X POST -f name=x', 'gh variable delete X'];

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-limits-')));
  const dir = path.join(base, 'proj');
  for (const rel of ['docs/guardrails', 'docs/plans']) mkdirSync(path.join(dir, rel), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PLAN());
  const rule = (id, run) => writeFileSync(path.join(dir, `docs/guardrails/${id}.md`), `---\nid: ${id}\ntitle: ${id}\nstatus: active\ndate: 2026-10-05\ntags: [guardrail]\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: "${id}"\n      run: "${run}"\n---\n\n## Guardrail\n\nAsk.\n`);
  rule('gated', GATE);
  rule('tracker', TRACKER);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  installGh(base, { defaultBranch: 'main', currentPr: 1, prs: [] });
  symlinkSync(cli, path.join(base, 'go-getter')); // go-getter on PATH, as the hook recognises it
  const saved = { PATH: process.env.PATH, GO_GETTER_HOME: process.env.GO_GETTER_HOME };
  process.env.PATH = `${base}${path.delimiter}${saved.PATH}`;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return {
    base, dir,
    ask: (command, host = 'codex') => evaluatePreTool(dir, { tool_name: 'Bash', tool_input: { command } }, host),
    run: (grants = APPROVABLE, steps = ['1', '2']) => startRun(dir, { plan: 'docs/plans/p.md', steps, grants }),
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(base, { recursive: true, force: true });
    },
  };
}
const quiet = (d) => !d.deny && !d.ask;

test('each always-human command matches its own catalog entry, so a freed or granted neighbour cannot cover it', () => {
  for (const [id, command] of Object.entries(ALWAYS_HUMAN)) assert.ok(matchGated(command).some((e) => e.id === id), `${command} is ${id}`);
  for (const command of SETTINGS) assert.ok(matchGated(command).some((e) => e.id === 'repo-settings'), command);
  assert.deepEqual(matchGated('gh api repos/o/r/pulls/1/comments -f body=x').map((e) => e.id), [], 'an ordinary api write is not a settings change');
  assert.deepEqual(APPROVABLE.filter((id) => id in ALWAYS_HUMAN), [], 'no always-human command is approvable');
});

test('inside a run that grants everything it can, and with every approvable shape also remembered, the always-human set is still denied', () => {
  const s = setup();
  try {
    s.run();
    for (const id of APPROVABLE) addShape(s.dir, id);
    for (const command of [...Object.values(ALWAYS_HUMAN), ...SETTINGS]) {
      assert.equal(s.ask(command).deny, true, `${command} on a host whose hook cannot ask`);
    }
    // And a shape the run grants cannot be used to carry one of them along.
    assert.equal(s.ask('git push origin feat/x && gh release create v1').deny, true);
  } finally {
    s.cleanup();
  }
});

test('on a host with native ask rules the always-human set keeps its ask rule, and the hook has no way to lift it', () => {
  const caps = loadCapabilities(root);
  const entries = gateEntries([{ tier: 2, guardrail: 'g', parsed: { kind: 'builtin', id: 'gate-command', args: { classes: 'irreversible,outward', grantable: 'git-push, pr-create, pr-merge, pr-close' } } }]);
  const rules = nativeRules('claude-code', entries, caps);
  for (const glob of ['Bash(git push --force*)', 'Bash(git push -f*)', 'Bash(gh release create *)', 'Bash(npm publish *)', 'Bash(gh repo edit *)', 'Bash(gh secret set *)', 'Bash(gh api -X *)']) {
    assert.ok(rules.includes(glob), glob);
  }
  for (const glob of ['Bash(git reset --hard*)', 'Bash(git rebase *)', 'Bash(git branch -D*)']) assert.ok(!rules.includes(glob), `${glob} is decided by the hook from the repository state`);
});

test('a shape that cannot be approved is refused at every door: the grant, the command line and a hand-edited record', () => {
  const s = setup();
  try {
    const env = { ...process.env };
    for (const id of ['release-create', 'git-tag-create', 'package-publish', 'repo-settings', 'git-push-force']) {
      const grant = spawnSync(process.execPath, [cli, 'run', 'start', 'docs/plans/p.md', '--grant', id], { cwd: s.dir, env, encoding: 'utf8' });
      assert.equal(grant.status, 1, `run start --grant ${id}`);
      const allow = spawnSync(process.execPath, [cli, 'approvals', 'allow', id], { cwd: s.dir, env, encoding: 'utf8' });
      assert.equal(allow.status, 1, `approvals allow ${id}`);
    }
    // A record written by hand (the hook prevents an agent from doing it) cannot grant them either.
    s.run(['pr-merge', 'release-create', 'git-tag-create']);
    const file = runsFile(env);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(Object.values(data.projects)[0].active.grants.includes('release-create'));
    for (const id of ['release-create', 'git-tag-create', 'package-publish']) assert.deepEqual(shapeAllowance(s.dir, id, 'x'), { allowed: false, never: true });
    assert.equal(s.ask('gh release create v1').deny, true);
    assert.ok(quiet(s.ask('git tag v1')), 'creating a tag is free (decision 0159)');
  } finally {
    s.cleanup();
  }
});

test('in a run, plan issue comment and close on a step of the range are free; create and every other step still ask', () => {
  const s = setup();
  try {
    const tracker = (c, host) => s.ask(`go-getter plan issue ${c}`, host);
    assert.equal(tracker('close 1 docs/plans/p.md', 'claude-code').ask, true, 'no run: asks');
    s.run(['pr-merge'], ['1', '2']);
    for (const host of ['claude-code', 'codex']) {
      assert.ok(quiet(tracker('comment 1 docs/plans/p.md --text hi', host)), `comment, ${host}`);
      assert.ok(quiet(tracker('close 2 docs/plans/p.md', host)), `close, ${host}`);
      assert.ok(quiet(tracker('close 2', host)), `close with the only plan, ${host}`);
      assert.ok(quiet(tracker('--dry-run close 2 docs/plans/p.md', host)));
    }
    assert.equal(tracker('create 1 docs/plans/p.md', 'claude-code').ask, true, 'create asks');
    assert.equal(tracker('create 1 docs/plans/p.md', 'codex').deny, true);
    assert.equal(tracker('close 3 docs/plans/p.md', 'claude-code').ask, true, 'a step outside the range asks');
    assert.equal(tracker('comment 9 docs/plans/p.md', 'claude-code').ask, true, 'an unknown step asks');
    assert.equal(tracker('close 1 docs/plans/other.md', 'claude-code').ask, true, 'another plan asks');
    assert.equal(tracker('close 3 docs/plans/p.md', 'codex').deny, true);
  } finally {
    s.cleanup();
  }
});

// Step 8 of run-plan-efficiency: the `context` stop on the measured size of the parent's context (`context-tokens`), with the call count
// (`context-calls`) as the fallback where no size is readable.
const usageLine = (tokens, extra = {}) => JSON.stringify({ type: 'assistant', ...extra, message: { id: `msg_${tokens}_${Math.random().toString(36).slice(2)}`, model: 'm', usage: { input_tokens: 10, cache_read_input_tokens: tokens - 30, cache_creation_input_tokens: 20, output_tokens: 999 } } });
const userLine = (chars) => JSON.stringify({ type: 'user', message: { content: 'x'.repeat(chars) } });
function context(s, { tokens, calls, lines } = {}) {
  mkdirSync(path.join(s.dir, 'docs/decisions'), { recursive: true });
  const data = [tokens ? `  context-tokens: "${tokens}"` : '', calls ? `  context-calls: "${calls}"` : ''].filter(Boolean).join('\n');
  if (data) writeFileSync(path.join(s.dir, 'docs/decisions/0001-c.md'), `---\nid: 0001-c\ntitle: c\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n${data}\n---\n\n## Decision\n\nx\n`);
  const transcript = path.join(s.base, 'transcript.jsonl');
  if (lines) writeFileSync(transcript, lines.join('\n') + '\n');
  s.run();
  return { transcript, call: (n = 1, t = transcript) => { for (let i = 0; i < n; i++) noteCall(s.dir, t ? { transcript: t } : {}); } };
}

test('context-tokens: usage under the limit hands out the step; at the limit the run stops as context, naming tokens, limit and source', () => {
  for (const [size, stops] of [[49999, false], [50000, true], [61234, true]]) {
    const s = setup();
    try {
      context(s, { tokens: 50000, lines: [usageLine(1000), userLine(50), usageLine(size), userLine(50)] }).call();
      const r = nextInRun(s.dir);
      if (!stops) { assert.equal(r.step?.id, '1', JSON.stringify(r.stop)); continue; }
      assert.equal(r.stop.code, 'context');
      assert.equal(r.stop.class, 'continue');
      assert.ok(r.stop.reason.includes(String(size)) && r.stop.reason.includes('50000') && /\busage\b/.test(r.stop.reason), r.stop.reason);
    } finally { s.cleanup(); }
  }
});

test('context-tokens: after compaction the file is large but the last usage is small, and usage wins over the estimate', () => {
  const s = setup();
  try {
    const c = context(s, { tokens: 50000, lines: [usageLine(180000), ...Array.from({ length: 40 }, () => userLine(20000)), usageLine(20000), userLine(100)] });
    c.call();
    assert.deepEqual(contextSize(c.transcript), { tokens: 20000, source: 'usage' });
    assert.equal(nextInRun(s.dir).step?.id, '1');
  } finally { s.cleanup(); }
});

test('context-tokens: entries of a side chain are not the parent\'s context', () => {
  const s = setup();
  try {
    const c = context(s, { tokens: 50000, lines: [usageLine(30000), usageLine(90000, { isSidechain: true }), userLine(10)] });
    c.call();
    assert.deepEqual(contextSize(c.transcript), { tokens: 30000, source: 'usage' });
    assert.equal(nextInRun(s.dir).step?.id, '1');
  } finally { s.cleanup(); }
});

test('context-tokens: a transcript without usage fields is measured by the estimate from its size', () => {
  const s = setup();
  try {
    const c = context(s, { tokens: 1000, lines: [userLine(3000), userLine(3000)] });
    c.call();
    const size = contextSize(c.transcript);
    assert.equal(size.source, 'estimate');
    assert.ok(size.tokens >= 1500, String(size.tokens));
    const r = nextInRun(s.dir);
    assert.equal(r.stop?.code, 'context');
    assert.ok(r.stop.reason.includes(String(size.tokens)) && r.stop.reason.includes('1000') && /\bestimate\b/.test(r.stop.reason), r.stop.reason);
  } finally { s.cleanup(); }
});

test('context-tokens: when the size is readable the call count does not stop the run earlier', () => {
  const s = setup();
  try {
    context(s, { tokens: 50000, calls: 2, lines: [usageLine(1000)] }).call(5);
    assert.equal(nextInRun(s.dir).step?.id, '1');
  } finally { s.cleanup(); }
});

test('context-tokens: where no size is readable, context-calls decides as before', () => {
  assert.equal(contextSize(undefined), null);
  for (const how of ['no path', 'missing file']) {
    const s = setup();
    try {
      const c = context(s, { tokens: 50000, calls: 2 });
      const t = how === 'no path' ? null : path.join(s.base, 'absent.jsonl');
      c.call(1, t);
      assert.equal(nextInRun(s.dir).step?.id, '1', how);
      c.call(1, t);
      const r = nextInRun(s.dir);
      assert.equal(r.stop?.code, 'context', how);
      assert.match(r.stop.reason, /made 2 of its own tool calls, the limit is 2/, how);
    } finally { s.cleanup(); }
  }
});

test('context-tokens unset: a large measured context does not stop the run, and the call count does as today', () => {
  const s = setup();
  try {
    const c = context(s, { calls: 3, lines: [usageLine(900000)] });
    c.call(2);
    assert.equal(nextInRun(s.dir).step?.id, '1');
    c.call();
    assert.match(nextInRun(s.dir).stop.reason, /made 3 of its own tool calls, the limit is 3/);
  } finally { s.cleanup(); }
});

test('context-tokens: after the stop a fresh session is measured on its own transcript, and with none reported the call count decides', () => {
  const s = setup();
  try {
    const c = context(s, { tokens: 50000, lines: [usageLine(70000)] });
    c.call();
    assert.equal(nextInRun(s.dir).stop?.code, 'context');
    assert.equal(nextInRun(s.dir).step?.id, '1', 'no call of a new session yet: the old transcript is not measured again');
    c.call();
    assert.equal(nextInRun(s.dir).stop?.code, 'context', 'the same session goes on: it is still too large');
    const fresh = path.join(s.base, 'fresh.jsonl');
    writeFileSync(fresh, usageLine(8000) + '\n');
    c.call(1, fresh);
    assert.equal(nextInRun(s.dir).step?.id, '1');
  } finally { s.cleanup(); }
});
