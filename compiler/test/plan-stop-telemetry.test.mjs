// RP1 of docs/plans/run-plan-autonomy.md: every stop of `plan run` writes one `plan:stop` metadata line, `metrics day` counts them, no text lands in the log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startRun, noteEvent } from '../src/runs/record.mjs';
import { nextInRun } from '../src/runs/next.mjs';
import { addItem, answerItem } from '../src/runs/queue.mjs';
import { readLog, LOG } from '../src/telemetry/record.mjs';
import { validateRecord } from '../src/telemetry/schema.mjs';
import { summarizePlanStops, pluginVersion } from '../src/runs/plan-stop.mjs';
import { dayReport } from '../src/metrics/day.mjs';

const MARK = 'SECRET-TITLE-xyzzy';
const step = (i, extra = '', marker = ' ') => `### ${i} Step ${i} ${MARK} — [${marker}]\nClass: implement · Effort: low · Needs: none · Check: \`true\`${extra}\nDo: ${MARK}.\nDone-when: done ${i}.\n`;
const PLAN = (steps) => `# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`;
const DECISION = '---\nid: 0001-t\ntitle: t\nstatus: active\ndate: 2026-10-05\ntags: [x]\ngo-getter:\n  telemetry-recording: metadata-log\n---\n\nx\n';

function setup(plan, { telemetry = true } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-planstop-')));
  const dir = path.join(base, 'proj');
  for (const rel of ['docs/plans', 'docs/decisions']) mkdirSync(path.join(dir, rel), { recursive: true });
  if (telemetry) writeFileSync(path.join(dir, 'docs/decisions/0001-t.md'), DECISION);
  writeFileSync(path.join(dir, 'docs/plans/p.md'), plan);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return { dir, start: () => startRun(dir, { plan: 'docs/plans/p.md', steps: ['1', '2'] }), cleanup: () => { saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved); rmSync(base, { recursive: true, force: true }); } };
}
const stops = (dir) => readLog(dir).filter((r) => r.event === 'plan:stop');

test('a stop writes one plan:stop line with class, code, numbers and version, and no text', () => {
  const s = setup(PLAN([step(1, ' · Human: owner decision'), step(2)]));
  try {
    s.start();
    assert.equal(nextInRun(s.dir).stop.code, 'human-needed');
    const [r, ...rest] = stops(s.dir);
    assert.equal(rest.length, 0);
    assert.equal(r.stopClass, 'owner');
    assert.equal(r.stopCode, 'human-needed');
    assert.equal(r.calls, 0);
    assert.ok(Number.isFinite(r.minutes) && r.minutes >= 0);
    assert.equal(r.version, pluginVersion());
    assert.equal(r.changed, true, 'the first stop is a change');
    assert.deepEqual(validateRecord(r), []);
    assert.ok(!readFileSync(path.join(s.dir, LOG), 'utf8').includes(MARK), 'no step title, reason or Do text reaches the log');
  } finally { s.cleanup(); }
});

test('a repeat stop with nothing changed reads changed=false; an answered queue item or a moved marker reads true', () => {
  const s = setup(PLAN([step(1, ' · Human: owner decision'), step(2)]));
  try {
    s.start();
    nextInRun(s.dir);
    nextInRun(s.dir);
    assert.deepEqual(stops(s.dir).map((r) => r.changed), [true, false]);
    addItem(s.dir, { class: 'blocking', question: `q ${MARK}`, step: '1' });
    nextInRun(s.dir); // stops on the queue item: a different stop
    nextInRun(s.dir);
    assert.equal(stops(s.dir).length, 4);
    assert.deepEqual(stops(s.dir).slice(2).map((r) => [r.stopCode, r.changed]), [['human-needed', true], ['human-needed', false]]);
    const run = JSON.parse(readFileSync(path.join(process.env.GO_GETTER_HOME, 'runs.json'), 'utf8'));
    const item = Object.values(run.projects)[0].active.queue[0];
    answerItem(s.dir, item.id, 'yes');
    nextInRun(s.dir);
    assert.equal(stops(s.dir).at(-1).changed, true, 'an answer changes the gate signature');
    assert.ok(!readFileSync(path.join(s.dir, LOG), 'utf8').includes(MARK));
  } finally { s.cleanup(); }
});

test('a read-only call records nothing, and with telemetry off nothing is written', () => {
  const s = setup(PLAN([step(1, ' · Human: owner decision'), step(2)]));
  const off = setup(PLAN([step(1, ' · Human: owner decision'), step(2)]), { telemetry: false });
  try {
    s.start();
    nextInRun(s.dir, { record: false });
    assert.equal(stops(s.dir).length, 0);
    off.start();
    nextInRun(off.dir);
    assert.deepEqual(readLog(off.dir), []);
  } finally { s.cleanup(); off.cleanup(); }
});

test('a red-attempts stop is classed blocked', () => {
  const s = setup(PLAN([step(1), step(2)]));
  try {
    s.start();
    for (let i = 0; i < 3; i++) noteEvent(s.dir, 'attempt', '1');
    nextInRun(s.dir);
    const r = stops(s.dir).at(-1);
    assert.equal(r.stopCode, 'red-attempts');
    assert.equal(r.stopClass, 'blocked');
  } finally { s.cleanup(); }
});

test('metrics day prints the counts by class, code and version', () => {
  const s = setup(PLAN([step(1, ' · Human: owner decision'), step(2)]));
  try {
    s.start();
    nextInRun(s.dir);
    nextInRun(s.dir);
    const day = new Date().toISOString().slice(0, 10);
    const rep = dayReport(s.dir, day, { exec: () => '[]', home: s.dir });
    assert.deepEqual(rep.planStops, { total: 2, byClass: { owner: 2 }, byCode: { 'human-needed': 2 }, byVersion: { [pluginVersion()]: 2 }, unchanged: 1 });
    assert.equal(summarizePlanStops([], day).total, 0);
  } finally { s.cleanup(); }
});

test('the schema refuses a plan:stop with text, a missing field, or the fields on another event', () => {
  const ok = { ts: new Date().toISOString(), event: 'plan:stop', stopClass: 'owner', stopCode: 'human-needed', calls: 3, minutes: 1.5, version: '0.10.0', changed: false };
  assert.deepEqual(validateRecord(ok), []);
  assert.notDeepEqual(validateRecord({ ...ok, reason: 'because the owner said so' }), []);
  assert.notDeepEqual(validateRecord({ ...ok, stopCode: 'a reason with spaces' }), []);
  assert.notDeepEqual(validateRecord({ ...ok, stopClass: 'whatever' }), []);
  const { changed, ...missing } = ok;
  assert.notDeepEqual(validateRecord(missing), []);
  assert.notDeepEqual(validateRecord({ ts: ok.ts, event: 'hook:error', stopClass: 'owner' }), []);
});
