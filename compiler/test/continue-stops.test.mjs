// S11 of docs/plans/single-run-flow.md: the two `continue` stops. `phase` fires once when the last step of a `## Phase N` is done and steps of
// a later phase remain; `context` fires when the parent's own tool calls, counted by the pre-tool hook in the run record, reach the project's limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startRun, activeRun } from '../src/runs/record.mjs';
import { nextInRun } from '../src/runs/next.mjs';
import { evaluatePreTool } from '../src/hook.mjs';

const step = (id, mark) => `### ${id} Step ${id} — [${mark}]\nClass: implement · Effort: low · Needs: none · Check: \`true\`\nDo: x${id}.\nDone-when: x${id}.\n`;
const plan = (m) => `# P — plan\n\n**Status legend**: x\n\n## Phase 1 — A\n\n${step('1', m[0])}\n${step('2', m[1])}\n## Phase 2 — B\n\n${step('3', m[2])}`;

function setup(contextCalls) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-continue-')));
  const dir = path.join(base, 'proj');
  for (const d of ['docs/plans', 'docs/decisions']) mkdirSync(path.join(dir, d), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  if (contextCalls) writeFileSync(path.join(dir, 'docs/decisions/0001-c.md'), `---\nid: 0001-c\ntitle: c\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  context-calls: "${contextCalls}"\n---\n\n## Decision\n\nx\n`);
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  const file = path.join(dir, 'docs/plans/p.md');
  return {
    dir,
    set: (m) => writeFileSync(file, plan(m)),
    start: (steps = ['1', '2', '3']) => startRun(dir, { plan: 'docs/plans/p.md', steps }),
    call: (extra = {}) => evaluatePreTool(dir, { tool_name: 'Read', tool_input: { file_path: 'x' }, session_id: extra.session ?? 's1', ...extra.payload }, 'claude-code'),
    cleanup: () => { saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved); rmSync(base, { recursive: true, force: true }); },
  };
}

test('the phase stop fires once at the boundary, not mid-phase, and not for a phase finished before the run', () => {
  const s = setup();
  try {
    s.set([' ', ' ', ' ']);
    s.start();
    assert.equal(nextInRun(s.dir).step.id, '1');
    s.set(['x', ' ', ' ']);
    assert.equal(nextInRun(s.dir).step.id, '2', 'mid-phase: no stop');
    s.set(['x', 'x', ' ']);
    const stop = nextInRun(s.dir);
    assert.equal(stop.stop.code, 'phase');
    assert.equal(stop.stop.class, 'continue');
    assert.match(stop.stop.reason, /Phase 1/);
    assert.equal(nextInRun(s.dir).step.id, '3', 'once per boundary: the next call goes on');
    s.set(['x', 'x', 'x']);
    assert.equal(nextInRun(s.dir).done, true, 'the last phase ends the run, not a phase stop');
  } finally { s.cleanup(); }
  const early = setup();
  try {
    early.set(['x', 'x', ' ']);
    early.start(['3']);
    assert.equal(nextInRun(early.dir).step.id, '3', 'phase 1 was done before the run began');
  } finally { early.cleanup(); }
});

test('the hook counts the parent\'s own tool calls in the run record; a subagent\'s are not counted; a new session adds to the same count', () => {
  const s = setup();
  try {
    s.set([' ', ' ', ' ']);
    s.start();
    s.call();
    s.call();
    s.call({ session: 's2' }); // after compaction or a resume the session id may change; the count is the run's
    s.call({ payload: { agent_id: 'sub-1' } });
    s.call({ payload: { agent_type: 'reviewer' } });
    assert.equal(activeRun(s.dir).counters.calls, 3);
  } finally { s.cleanup(); }
});

test('the context stop fires at the project\'s limit (default 150), reads the record, and starts a fresh count after it', () => {
  const s = setup(3);
  try {
    s.set([' ', ' ', ' ']);
    s.start();
    assert.equal(nextInRun(s.dir).step.id, '1');
    s.call(); s.call();
    assert.equal(nextInRun(s.dir).step.id, '1', 'two calls: below the limit');
    s.call();
    const stop = nextInRun(s.dir);
    assert.equal(stop.stop.code, 'context');
    assert.equal(stop.stop.class, 'continue');
    assert.match(stop.stop.reason, /3 of its own tool calls/);
    assert.equal(nextInRun(s.dir).step.id, '1', 'a fresh session starts a fresh count');
  } finally { s.cleanup(); }
  const dflt = setup();
  try {
    dflt.set([' ', ' ', ' ']);
    dflt.start();
    for (let i = 0; i < 149; i++) dflt.call();
    assert.equal(nextInRun(dflt.dir).step.id, '1');
    dflt.call();
    assert.equal(nextInRun(dflt.dir).stop.code, 'context');
  } finally { dflt.cleanup(); }
});

test('the hook records the parent session\'s transcript path in the run, so the context size can be measured', () => {
  const s = setup();
  try {
    s.set([' ', ' ', ' ']);
    s.start();
    s.call({ payload: { transcript_path: '/tmp/t-parent.jsonl' } });
    s.call({ payload: { agent_id: 'sub-1', transcript_path: '/tmp/t-sub.jsonl' } });
    assert.equal(activeRun(s.dir).transcript, '/tmp/t-parent.jsonl', 'a subagent\'s transcript never replaces the parent\'s');
  } finally { s.cleanup(); }
});
