// Plan step S4 (docs/plans/single-run-flow.md): a red check whose cause is outside the diff has a stop of its own, counts no fix attempt,
// and `plan next` names the exact form of a CI wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { startRun, activeRun } from '../src/runs/record.mjs';
import { nextInRun } from '../src/runs/next.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const step = (id) => `### ${id} Step ${id} — [ ]\nClass: implement · Needs: none · Check: \`true\`\nDo: x.\nDone-when: done ${id}.\n`;

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-external-red-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), `# P — plan\n\n**Status legend**: x\n\n${[step(1), step(2)].join('\n')}`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home') };
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = env.GO_GETTER_HOME;
  startRun(dir, { plan: 'docs/plans/p.md', steps: ['1', '2'] });
  return {
    dir,
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env }),
    cleanup: () => { saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved); rmSync(base, { recursive: true, force: true }); },
  };
}

test('an external record stops the run with the cause and counts no fix attempt', () => {
  const s = setup();
  try {
    const r = s.cli('plan', 'attempt', '1', '--external', 'the package registry is down');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /external/);
    const n = nextInRun(s.dir);
    assert.equal(n.stop.code, 'external-red');
    assert.equal(n.stop.class, 'external');
    assert.equal(n.stop.step, '1');
    assert.match(n.stop.reason, /package registry is down/);
    assert.equal(activeRun(s.dir).counters.attempts['1'] ?? 0, 0, 'no fix attempt is counted');
  } finally { s.cleanup(); }
});

test('two ordinary attempts still give red-attempts', () => {
  const s = setup();
  try {
    assert.equal(s.cli('plan', 'attempt', '1').status, 0);
    assert.equal(s.cli('plan', 'attempt', '1').status, 0);
    const n = nextInRun(s.dir);
    assert.equal(n.stop.code, 'red-attempts');
    assert.equal(n.stop.class, 'blocked');
  } finally { s.cleanup(); }
});

test('an external record needs a cause, and the step must be in the run', () => {
  const s = setup();
  try {
    const empty = s.cli('plan', 'attempt', '1', '--external');
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /cause/);
    const unknown = s.cli('plan', 'attempt', '9', '--external', 'x');
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /no active run has step 9/);
  } finally { s.cleanup(); }
});

test('plan next names the exact form of a CI wait', () => {
  const s = setup();
  try {
    const r = s.cli('plan', 'next', '--auto');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /go-getter watch --until done -- <command>/);
    const manual = s.cli('plan', 'next', 'docs/plans/p.md');
    assert.match(manual.stdout, /go-getter watch --until done -- <command>/);
  } finally { s.cleanup(); }
});
