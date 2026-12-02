// Plan step S2 (docs/plans/single-run-flow.md): every stop code belongs to one of five classes, by what unblocks the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startRun } from '../src/runs/record.mjs';
import { nextInRun, STOP_CLASSES, STOP_VERDICTS, classOf } from '../src/runs/next.mjs';
import { buildReport } from '../src/runs/report.mjs';

const EXPECTED = {
  owner: ['human-needed', 'plan-unapproved', 'spend-cap', 'no-run', 'repeated-denial'],
  time: ['window', 'timeout'],
  blocked: ['needs-open', 'red-attempts'],
  external: ['external-red'],
  continue: ['context', 'phase'],
};

test('every code of the table yields its class and no code is in two classes', () => {
  const seen = new Map();
  for (const [cls, codes] of Object.entries(EXPECTED)) {
    for (const code of codes) {
      assert.equal(classOf(code), cls, code);
      assert.equal(seen.has(code), false, `${code} is in two classes`);
      seen.set(code, cls);
    }
  }
  assert.deepEqual(Object.keys(STOP_CLASSES).sort(), [...seen.keys()].sort(), 'the table holds exactly the expected codes');
  assert.deepEqual(Object.keys(STOP_VERDICTS).sort(), Object.keys(EXPECTED).sort());
});

test('an unmapped code is an error, not a silent class', () => {
  assert.throws(() => classOf('made-up-code'), /unmapped stop code/);
});

function setup(plan) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-stop-classes-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), plan);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return { dir, cleanup: () => { saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved); rmSync(base, { recursive: true, force: true }); } };
}
const plan = `# P — plan\n\n**Status legend**: x\n\n### 1 One — [ ]\nClass: implement · Needs: none · Human: sign off · Check: \`true\`\nDo: x.\nDone-when: done.\n`;

test('a stop returned by next carries its class, and the report prints the verdict from it', () => {
  const s = setup(plan);
  try {
    startRun(s.dir, { plan: 'docs/plans/p.md', steps: ['1'] });
    const r = nextInRun(s.dir);
    assert.equal(r.stop.code, 'human-needed');
    assert.equal(r.stop.class, 'owner');
    assert.equal(nextInRun(path.join(s.dir, '..')).stop?.class, 'owner', 'no run is a stop of class owner too');
    const run = { plan: 'docs/plans/p.md', steps: ['1'], startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), stop: r.stop, counters: {} };
    assert.match(buildReport(s.dir, run).text, /\*\*Verdict:\*\* WAITING-OWNER/);
  } finally { s.cleanup(); }
});

test('a run that timed out or ended with steps left and no recorded stop is not reported as done', () => {
  const s = setup(plan);
  try {
    const base = { plan: 'docs/plans/p.md', steps: ['1'], startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), counters: {} };
    assert.match(buildReport(s.dir, { ...base, endReason: 'timeout' }).text, /\*\*Verdict:\*\* WAITING-TIME/);
    assert.match(buildReport(s.dir, base).text, /\*\*Verdict:\*\* CONTINUE/);
  } finally { s.cleanup(); }
});
