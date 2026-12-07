// S14 of docs/plans/single-run-flow.md: the old spellings carry a deprecation notice that names `plan run`, INSTALLING.md describes the one flow, and
// the old skill points to the new one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'compiler/bin/go-getter.mjs');
const PLAN = '# P — plan\n\n**Status legend**: x\n\n### 1 One — [ ]\nClass: implement · Effort: low · Needs: none · Check: `true`\nDo: a.\nDone-when: a.\n';

function project() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-deprec-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PLAN);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home') };
  return { dir, env, run: (...a) => spawnSync(process.execPath, [cli, ...a], { cwd: dir, env, encoding: 'utf8' }), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('every old spelling prints a notice that names plan run; plan run itself prints none', () => {
  const spellings = [['plan', 'next', 'docs/plans/p.md'], ['plan', 'next', '--auto', 'docs/plans/p.md'], ['plan', 'start', '--auto', 'docs/plans/p.md'], ['run', 'start', 'docs/plans/p.md'], ['run', 'status'], ['run', 'next']];
  for (const args of spellings) {
    const p = project();
    try {
      const r = p.run(...args);
      assert.match(r.stderr, /deprecated, use go-getter plan run/, args.join(' '));
    } finally { p.cleanup(); }
  }
  const p = project();
  try {
    assert.doesNotMatch(p.run('plan', 'run', 'docs/plans/p.md').stderr, /deprecated/);
    assert.doesNotMatch(p.run('plan', 'status').stderr, /deprecated/);
  } finally { p.cleanup(); }
});

test('INSTALLING.md describes the one flow: plan approve, then plan run, the start sheet, the queue, and no manual mode', () => {
  const text = readFileSync(path.join(root, 'INSTALLING.md'), 'utf8');
  const section = text.slice(text.indexOf('## Autonomous runs'));
  const body = section.slice(0, section.indexOf('\n## ', 5) > 0 ? section.indexOf('\n## ', 5) : undefined);
  assert.match(body, /go-getter plan run/);
  assert.match(body, /start sheet/i);
  assert.match(body, /go-getter plan queue/);
  assert.match(body, /go-getter plan state/);
  assert.match(body, /run-plan/);
  assert.match(body, /deprecated/i);
  assert.doesNotMatch(body, /follow `plan next --auto`/, 'the skill is no longer told to follow plan next --auto');
  assert.doesNotMatch(body, /run start <plan>/, 'run start is no longer the way to start');
});

test('the autonomous-run skill is a pointer to run-plan', () => {
  const text = readFileSync(path.join(root, 'src/skills/autonomous-run/SKILL.md'), 'utf8');
  assert.match(text, /run-plan/);
});
