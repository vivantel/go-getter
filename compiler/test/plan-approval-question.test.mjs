// A plan is approved at the question tool: the hook records it from a person's answer to the question go-getter printed, and
// from nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { approvalQuestion, approveFromAnswer } from '../src/plan-question.mjs';
import { approvalStatus } from '../src/plan-approval.mjs';
import { evaluatePreTool } from '../src/hook.mjs';

const PLAN = '# P\n\n### 1 Make it — [ ]\nClass: implement\nDo: make it.\nDone-when: it is made.\n';

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-ask-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  const file = path.join(dir, 'docs/plans/p.md');
  writeFileSync(file, PLAN);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home'), CLAUDE_CODE_SESSION_ATTENDED: '1' };
  const q = approvalQuestion(file);
  const answer = (question = q, label = 'Approve', e = env) => approveFromAnswer({ questions: [question] }, { answers: { [question.question]: label } }, { env: e });
  return { dir, file, env, q, answer, state: () => approvalStatus(file, env).state, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('the answer Approve to the printed question approves the plan', () => {
  const s = setup();
  try {
    assert.equal(s.state(), 'none');
    assert.deepEqual(s.answer(), [s.file]);
    assert.equal(s.state(), 'approved');
    assert.match(readFileSync(s.file, 'utf8'), /\*\*Approval\*\*: approved .* by Owner/);
  } finally {
    s.cleanup();
  }
});

test('another answer, a reworded question or an unattended session approves nothing', () => {
  const s = setup();
  try {
    s.answer(s.q, 'Not now');
    s.answer({ ...s.q, question: s.q.question.replace('1 step', 'nothing') });
    s.answer({ ...s.q, options: [{ label: 'Approve', description: 'Just continue.' }, s.q.options[1]] });
    s.answer(s.q, 'Approve', { ...s.env, CLAUDE_CODE_SESSION_ATTENDED: '0' });
    assert.equal(s.state(), 'none');
  } finally {
    s.cleanup();
  }
});

test('a plan changed after the question was asked is not approved by its answer', () => {
  const s = setup();
  try {
    writeFileSync(s.file, PLAN.replace('make it.', 'delete it.'));
    s.answer();
    assert.equal(s.state(), 'none');
  } finally {
    s.cleanup();
  }
});

test('an approval question that brings its own answer, or comes from a subagent, is refused', () => {
  const s = setup();
  try {
    const call = (extra, over = {}) => evaluatePreTool(s.dir, { tool_name: 'AskUserQuestion', tool_input: { questions: [s.q], ...extra }, ...over }, 'claude-code');
    assert.equal(call({ answers: { [s.q.question]: 'Approve' } }).deny, true);
    assert.equal(call({}, { agent_id: 'a1' }).deny, true);
    assert.equal(call({}).deny, false);
  } finally {
    s.cleanup();
  }
});
