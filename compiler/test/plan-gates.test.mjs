// Plan step S3 (docs/plans/single-run-flow.md): a gated step is not ready. A `Human:` or `Owner: human` step returns an owner stop,
// a step whose `Window:` date is in the future returns a time stop with the date, a past window is ready.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, nextSteps, nextStops } from '../src/plan.mjs';

const NOW = new Date('2026-12-04T10:00:00Z');
const step = (id, extra = '') => `### ${id} Step ${id} — [ ]\nClass: implement · Needs: none${extra} · Check: \`true\`\nDo: x.\nDone-when: done ${id}.\n`;
const parse = (steps) => parsePlan(`# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`, 'docs/plans/p.md');

test('a step with Human:, Owner: human or a future Window is not listed as ready', () => {
  const plan = parse([step(1, ' · Human: sign off'), step(2, ' · Owner: human'), step(3, ' · Window: 2026-12-08'), step(4)]);
  assert.deepEqual(nextSteps(plan, undefined, new Map(), { now: NOW }).map((o) => o.id), ['4']);
});

test('the gated steps come back as stops: owner for the first two, time with the date for the third', () => {
  const plan = parse([step(1, ' · Human: sign off'), step(2, ' · Owner: human'), step(3, ' · Window: 2026-12-08')]);
  assert.deepEqual(nextSteps(plan, undefined, new Map(), { now: NOW }), []);
  const stops = nextStops(plan, new Map(), { now: NOW });
  assert.deepEqual(stops.map((s) => [s.step, s.code, s.class]), [['1', 'human-needed', 'owner'], ['2', 'human-needed', 'owner'], ['3', 'window', 'time']]);
  assert.equal(stops[2].until, '2026-12-08');
  assert.match(stops[2].reason, /2026-12-08/);
});

test('a past window, or today, is ready', () => {
  const plan = parse([step(1, ' · Window: 2026-12-03'), step(2, ' · Window: 2026-12-04')]);
  assert.deepEqual(nextSteps(plan, undefined, new Map(), { now: NOW }).map((o) => o.id), ['1', '2']);
  assert.deepEqual(nextStops(plan, new Map(), { now: NOW }), []);
});

test('a step whose Needs are open yields no stop of its own', () => {
  const plan = parse([step(1), `### 2 Step 2 — [ ]\nClass: implement · Needs: 1 · Human: sign off · Check: \`true\`\nDo: x.\nDone-when: done 2.\n`]);
  assert.deepEqual(nextStops(plan, new Map(), { now: NOW }), []);
});

test('an unknown field value is still a parse problem', () => {
  assert.match(parse([step(1, ' · Window: soon')]).problems.join('\n'), /Window "soon"/);
  assert.match(parse([step(1, ' · Window: 2026-13-45')]).problems.join('\n'), /Window "2026-13-45"/);
  assert.match(parse([step(1, ' · Owner: robot')]).problems.join('\n'), /unknown Owner "robot"/);
  assert.deepEqual(parse([step(1, ' · Window: 2026-12-08')]).problems, []);
});

import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { startRun } from '../src/runs/record.mjs';
import { nextInRun } from '../src/runs/next.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');

function repo(steps) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-plan-gates-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), `# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return { dir, cleanup: () => { saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved); rmSync(base, { recursive: true, force: true }); } };
}

test('plan next prints the stop when only gated steps are ready, and a run stops on a future window', () => {
  const future = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const r = repo([step(1, ` · Window: ${future}`)]);
  try {
    const out = spawnSync(process.execPath, [cli, 'plan', 'next', '--json', 'docs/plans/p.md'], { cwd: r.dir, encoding: 'utf8', env: process.env });
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.stop.code, 'window');
    assert.equal(parsed.stop.class, 'time');
    assert.equal(parsed.stop.until, future);
    startRun(r.dir, { plan: 'docs/plans/p.md', steps: ['1'] });
    const n = nextInRun(r.dir);
    assert.equal(n.stop.code, 'window');
    assert.equal(n.stop.class, 'time');
    assert.match(n.stop.reason, new RegExp(future));
  } finally { r.cleanup(); }
});

test('a run neither stops late nor co-dispatches: later gated steps are not handed out with the first', () => {
  const future = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const r = repo([step(1), step(2, ` · Window: ${future}`), step(3, ' · Owner: human'), step(4)]);
  try {
    startRun(r.dir, { plan: 'docs/plans/p.md', steps: ['1', '2', '3', '4'] });
    const n = nextInRun(r.dir);
    assert.equal(n.step.id, '1');
    assert.deepEqual(n.steps.map((s) => s.id), ['1', '4'].slice(0, n.steps.length), 'only ungated steps are offered with the first');
    assert.equal(n.steps.some((s) => ['2', '3'].includes(s.id)), false);
  } finally { r.cleanup(); }
});

test('a run stops on a first step that is Owner: human, as it does for Human:', () => {
  const r = repo([step(1, ' · Owner: human')]);
  try {
    startRun(r.dir, { plan: 'docs/plans/p.md', steps: ['1'] });
    const n = nextInRun(r.dir);
    assert.equal(n.stop.code, 'human-needed');
    assert.equal(n.stop.class, 'owner');
  } finally { r.cleanup(); }
});
