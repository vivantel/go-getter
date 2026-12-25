// A plan approval given at the host's question tool (draft decision plan-approval-at-the-question-tool). `plan approval-question`
// prints the one question that can approve a plan; the post-tool hook records the approval when a person answered exactly that
// question with Approve. The agent writes nothing to the store: it only passes the question on.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parsePlan, repoRoot } from './plan.mjs';
import { approvalId, stepHashes } from './plan-approval.mjs';
import { approvePlan } from './plan-draft.mjs';
import { buildSheet } from './runs/sheet.mjs';
import { cleanGitEnv } from './git-env.mjs';

export const APPROVE = 'Approve';
const MARKER = /\[go-getter approval [0-9a-f]{12}\]$/;
const PREFIX = 'Approve the plan ';
const SUFFIX = ' so it can run?';

// The question for the plan file as it is now, in the shape of the question tool. Everything the person sees comes from here:
// what the approval covers is in the question text, so a changed plan or start sheet makes a different question.
export function approvalQuestion(file) {
  const abs = realpathSync(file);
  const root = realpathSync(repoRoot(path.dirname(abs)));
  const text = readFileSync(abs, 'utf8');
  const steps = parsePlan(text).steps;
  if (!steps.length) throw new Error(`${path.basename(abs)} has no steps to approve`);
  const sheet = buildSheet(root, abs);
  const id = approvalId(path.relative(root, abs).split(path.sep).join('/'), stepHashes(text));
  const covers = [
    `${steps.length} step${steps.length > 1 ? 's' : ''}`,
    `command shapes: ${sheet.shapes.join(', ') || 'none'}`,
    `waits for you: ${sheet.longLead.map((l) => l.step).join(', ') || 'none'}`,
    `defaults: ${sheet.defaults.map((d) => d.replace(/\.$/, '')).join('; ') || 'none'}`,
    `${sheet.hours} hours, ${sheet.spendCapUsd ? `spend cap $${sheet.spendCapUsd}` : 'no spend cap'}`,
    `delivery ${sheet.delivery}`,
  ].join('. ');
  return {
    header: 'Approve plan',
    question: `${PREFIX}${abs}${SUFFIX} It covers: ${covers}. [go-getter approval ${id}]`,
    multiSelect: false,
    options: [
      { label: APPROVE, description: 'Record your approval. The run may start and use what is listed above.' },
      { label: 'Not now', description: 'Nothing is recorded and the run does not start.' },
    ],
  };
}

const planOf = (question) => {
  const s = String(question ?? '');
  const end = s.indexOf(SUFFIX);
  return MARKER.test(s) && s.startsWith(PREFIX) && end > 0 ? s.slice(PREFIX.length, end) : null;
};
export const approvalQuestions = (input) => [].concat(input?.questions ?? []).filter((q) => MARKER.test(String(q?.question ?? '')));

// Records the approvals a person's answers give. Only in a session the host says is attended, only for a question that is,
// field for field, the one `approvalQuestion` prints now, and only for the answer Approve. Returns the plan files approved.
export function approveFromAnswer(input, response, { env = process.env, now = new Date() } = {}) {
  if (env.CLAUDE_CODE_SESSION_ATTENDED !== '1') return [];
  const approved = [];
  for (const q of approvalQuestions(input)) {
    const file = planOf(q.question);
    if (!file || response?.answers?.[q.question] !== APPROVE) continue;
    try {
      if (!isDeepStrictEqual(q, approvalQuestion(file))) continue;
      const by = execFileSync('git', ['config', 'user.name'], { cwd: path.dirname(file), env: cleanGitEnv(env), encoding: 'utf8' }).trim();
      approvePlan(file, { by, now, env });
      approved.push(file);
    } catch {
      // a plan that cannot be read approves nothing
    }
  }
  return approved;
}
