// S8 of docs/plans/single-run-flow.md: `delivery` says when a pull request opens (per step, per phase or per run) and `empty-run` says what a run
// with nothing to do does. An empty run opens no pull request and commits a State note only onto a branch that already has an open one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { deliveryHold } from '../src/runs/delivery.mjs';
import { installGh } from './support/gh-stub.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const step = (id, mark) => `### ${id} Step ${id} — [${mark}]\nClass: implement · Effort: low · Needs: none · Check: \`true\`\nDo: x${id}.\nDone-when: x${id}.\n`;
const PHASED = (marks) => `# P — plan\n\n**Status legend**: x\n\n## Phase 1 — A\n\n${step('1', marks[0])}\n${step('2', marks[1])}\n## Phase 2 — B\n\n${step('3', marks[2])}`;
const run = (steps) => ({ plan: 'docs/plans/p.md', steps });

test('delivery: per-step never holds, per-phase holds until the phase is done, per-run until the range is', () => {
  const ids = ['1', '2', '3'];
  assert.equal(deliveryHold(PHASED(['x', ' ', ' ']), run(ids), 'per-step').hold, false);
  const mid = deliveryHold(PHASED(['x', ' ', ' ']), run(ids), 'per-phase');
  assert.equal(mid.hold, true);
  assert.match(mid.reason, /phase 1/i);
  assert.equal(deliveryHold(PHASED(['x', 'x', ' ']), run(ids), 'per-phase').hold, false, 'phase 1 is complete');
  assert.equal(deliveryHold(PHASED(['x', 'x', ' ']), run(ids), 'per-run').hold, true);
  assert.equal(deliveryHold(PHASED(['x', 'x', 'x']), run(ids), 'per-run').hold, false);
});

test('delivery: a step skipped for a missing shape does not hold the phase for ever', () => {
  const r = { ...run(['1', '2', '3']), counters: { skipped: { 2: 'pr-merge' } } };
  assert.equal(deliveryHold(PHASED(['x', ' ', ' ']), r, 'per-phase').hold, false);
});

function setup({ answer, pr }) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-empty-')));
  const dir = path.join(base, 'proj');
  for (const d of ['docs/plans', 'docs/decisions']) mkdirSync(path.join(dir, d), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PHASED(['x', 'x', 'x']));
  if (answer) writeFileSync(path.join(dir, 'docs/decisions/0001-p.md'), `---\nid: 0001-p\ntitle: p\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  empty-run: ${answer}\n---\n\n## Decision\n\nx\n`);
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'feat/x');
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'o@example.test');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const gh = installGh(base, { defaultBranch: 'main', currentPr: pr ? 7 : 99, prs: pr ? [{ number: 7, state: 'OPEN' }] : [] });
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home'), PATH: `${base}${path.delimiter}${process.env.PATH}` };
  return { dir, git, gh, cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' }), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('an empty run reports only: exit 0, no run record, no commit, no pull request (empty-run none, the default)', () => {
  const s = setup({});
  try {
    const before = s.git('rev-parse', 'HEAD');
    const r = s.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nothing to do/);
    assert.equal(s.git('rev-parse', 'HEAD'), before);
    assert.ok(!s.gh.calls().some((c) => c.args?.[0] === 'pr' && c.args?.[1] === 'create'), 'no pull request');
    assert.doesNotMatch(readFileSync(path.join(s.dir, 'docs/plans/p.md'), 'utf8'), /## State/);
  } finally { s.cleanup(); }
});

test('empty-run note-pr commits a State note only onto a branch with an open pull request', () => {
  const withPr = setup({ answer: 'note-pr', pr: true });
  try {
    const before = withPr.git('rev-parse', 'HEAD');
    const r = withPr.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(withPr.git('rev-parse', 'HEAD'), before, 'a State note was committed');
    assert.match(readFileSync(path.join(withPr.dir, 'docs/plans/p.md'), 'utf8'), /## State/);
    assert.match(withPr.git('log', '-1', '--format=%s'), /State note/);
  } finally { withPr.cleanup(); }
  const noPr = setup({ answer: 'note-pr', pr: false });
  try {
    const before = noPr.git('rev-parse', 'HEAD');
    const r = noPr.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(noPr.git('rev-parse', 'HEAD'), before, 'no open pull request: nothing is committed');
    assert.doesNotMatch(readFileSync(path.join(noPr.dir, 'docs/plans/p.md'), 'utf8'), /## State/);
  } finally { noPr.cleanup(); }
});
