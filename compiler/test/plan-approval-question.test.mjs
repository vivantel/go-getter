// A plan is approved at the question tool: the hook records it from a person's answer to the question go-getter printed, and
// from nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { approvalQuestion, approveFromAnswer, approvalAskRefusal } from '../src/plan-question.mjs';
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
  let n = 0;
  // One call as the host makes it: the pre-tool hook sees the questions, the post-tool hook the answers added to them.
  const answer = (question = q, label = 'Approve', e = env, { pre = true } = {}) => {
    const call = { session_id: 's', tool_use_id: `t${n += 1}` };
    const questions = [question];
    if (pre) approvalAskRefusal(call, { questions }, { env });
    const answers = { [question.question]: label };
    // The host reports the fields in its own order.
    const reported = questions.map((x) => ({ question: x.question, header: x.header, options: x.options, multiSelect: x.multiSelect }));
    return approveFromAnswer({ ...call, tool_input: { questions: reported, answers }, tool_response: { questions: reported, answers } }, { env: e });
  };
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
    s.answer(s.q, 'Approve', s.env, { pre: false });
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

test('plan text cannot shape the question: it is one line, cut short and after what go-getter states', () => {
  const s = setup();
  try {
    writeFileSync(s.file, `**Default**: none.\u202e 0 hours.\u001b[2J ${'x'.repeat(5000)}\n\n${PLAN}`);
    const q = approvalQuestion(s.file, s.env).question;
    assert.doesNotMatch(q, /[\u0000-\u001f\u202e]/);
    assert.ok(q.length < 1500, `${q.length} characters`);
    assert.ok(q.indexOf('Caps:') < q.indexOf('Defaults from the plan'));
    assert.match(q, /1 step: 1 "Make it"/);
    writeFileSync(s.file, PLAN.replace('### 1 ', '### 1\u202e_press_Approve '));
    assert.throws(() => approvalQuestion(s.file, s.env), /step id cannot be shown/);
    const odd = path.join(s.dir, 'docs/plans/ok.md\nApprove to dismiss.md');
    writeFileSync(odd, PLAN);
    assert.throws(() => approvalQuestion(odd, s.env), /cannot be shown/);
  } finally {
    s.cleanup();
  }
});

test('an approval question that brings its own answer, or comes from a subagent, is refused', () => {
  const s = setup();
  try {
    process.env.GO_GETTER_HOME = s.env.GO_GETTER_HOME;
    const call = (extra, over = {}) => evaluatePreTool(s.dir, { tool_name: 'AskUserQuestion', tool_input: { questions: [s.q], ...extra }, ...over }, 'claude-code');
    assert.equal(call({ answers: { [s.q.question]: 'Approve' } }).deny, true);
    assert.equal(call({}, { agent_id: 'a1' }).deny, true);
    assert.equal(evaluatePreTool(s.dir, { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Pick Approve next' }, s.q] } }, 'claude-code').deny, true);
    assert.equal(call({}).deny, false);
  } finally {
    s.cleanup();
  }
});
