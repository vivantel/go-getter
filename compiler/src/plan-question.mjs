// A plan approval given at the host's question tool (draft decision plan-approval-at-the-question-tool). `plan approval-question`
// prints the one question that can approve a plan; the post-tool hook records the approval when a person answered exactly that
// question with Approve. The agent writes nothing to the store: it only passes the question on.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parsePlan, repoRoot } from './plan.mjs';
import { approvalId, approvalStatus, stepHashes } from './plan-approval.mjs';
import { storeDir } from './secrets/approvals.mjs';
import { approvePlan } from './plan-draft.mjs';
import { buildSheet } from './runs/sheet.mjs';
import { cleanGitEnv } from './git-env.mjs';

export const APPROVE = 'Approve';
const MARKER = /\[go-getter approval [0-9a-f]{12}\]$/;
const PREFIX = 'Approve the plan ';
const SUFFIX = ' so it can run?';

// Text from the plan is data in a question a person decides on: no control or direction characters, one line, cut short, and
// always after the facts go-getter states itself.
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
// A step id is shown as it is, so it must look like one.
const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;
const shown = (value, max) => {
  const line = String(value ?? '').replace(new RegExp(UNSHOWABLE, 'gu'), ' ').replace(/"/g, "'").replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const listed = (items, max, none = 'none') => (items.length ? `${items.slice(0, max).join('; ')}${items.length > max ? `; and ${items.length - max} more` : ''}` : none);
const MAX_PATH = 300;

// The question for the plan file as it is now, in the shape of the question tool. What the approval covers is in the question
// text, so a changed plan or start sheet makes a different question.
export function approvalQuestion(file, env = process.env) {
  const abs = realpathSync(file);
  if (UNSHOWABLE.test(abs) || abs.length > MAX_PATH) throw new Error('the plan path cannot be shown in a question; a person runs: ! go-getter plan approve <plan>');
  const root = realpathSync(repoRoot(path.dirname(abs)));
  const text = readFileSync(abs, 'utf8');
  const steps = parsePlan(text).steps;
  if (!steps.length) throw new Error(`${path.basename(abs)} has no steps to approve`);
  const sheet = buildSheet(root, abs);
  const id = approvalId(path.relative(root, abs).split(path.sep).join('/'), stepHashes(text));
  const before = approvalStatus(abs, env);
  if ([...steps.map((s) => s.id), ...(before.changed ?? []), ...(before.removed ?? [])].some((i) => !STEP_ID.test(i))) throw new Error('a step id cannot be shown in a question; fix the id, or a person runs: ! go-getter plan approve <plan>');
  const covers = [
    `Command shapes it may use: ${sheet.shapes.join(', ') || 'none'}.`,
    `Caps: ${sheet.hours} hours, ${sheet.spendCapUsd ? `spend $${sheet.spendCapUsd}` : 'no spend cap'}. Delivery: ${sheet.delivery}. Empty run: ${sheet.emptyRun}.`,
    ...(before.state === 'stale' ? [`Approved before; since then changed: ${before.changed.join(', ') || 'none'}, removed: ${before.removed.join(', ') || 'none'}.`] : []),
    `${steps.length} step${steps.length > 1 ? 's' : ''}: ${listed(steps.map((s) => `${s.id} "${shown(s.title, 60)}"`), 20)}.`,
    `Waits for you: ${listed(sheet.longLead.map((l) => `${l.step} (${shown(l.what, 60)})`), 10)}.`,
    `Defaults from the plan: ${listed(sheet.defaults.map((d) => `"${shown(d, 120)}"`), 6)}.`,
    'What each step does is in the file.',
  ].join(' ');
  return {
    header: 'Approve plan',
    question: `${PREFIX}${abs}${SUFFIX} ${covers} [go-getter approval ${id}]`,
    multiSelect: false,
    options: [
      { label: APPROVE, description: 'Record your approval. The run may start and use what is listed above.' },
      { label: 'Not now', description: 'Nothing is recorded and the run does not start.' },
    ],
  };
}

// The pre-tool hook notes each approval question it let through, and only an answer to a noted one counts: had that hook
// failed or been skipped, a call could have carried its own answer.
const askedFile = (env) => path.join(storeDir(env), 'plan-questions.json');
// The host hands the two hooks the same questions, not always with their fields in the same order.
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const askKey = (payload, input) => createHash('sha256').update(JSON.stringify([payload?.session_id ?? '', payload?.tool_use_id ?? '', sorted(input?.questions ?? [])])).digest('hex');
function asked(env) {
  try { return [].concat(JSON.parse(readFileSync(askedFile(env), 'utf8'))); } catch { return []; }
}
function save(keys, env) {
  mkdirSync(storeDir(env), { recursive: true, mode: 0o700 });
  writeFileSync(askedFile(env), `${JSON.stringify(keys.slice(-20))}\n`, { mode: 0o600 });
}

// Why a question-tool call that asks for a plan approval is refused, or null; a call let through is noted.
export function approvalAskRefusal(payload, input, { subagent = false, env = process.env } = {}) {
  if (!approvalQuestions(input).length) return null;
  if (subagent || input.answers || input.annotations) return 'blocked: a plan approval question is asked by the main session and carries no answers of its own; pass what go-getter plan approval-question prints, unchanged';
  if (input.questions.length !== 1) return 'blocked: a plan approval question is asked alone; ask it in its own call';
  save([...asked(env), askKey(payload, input)], env);
  return null;
}

const planOf = (question) => {
  const s = String(question ?? '');
  const end = s.indexOf(SUFFIX);
  return MARKER.test(s) && s.startsWith(PREFIX) && end > 0 ? s.slice(PREFIX.length, end) : null;
};
export const approvalQuestions = (input) => [].concat(input?.questions ?? []).filter((q) => MARKER.test(String(q?.question ?? '')));

// Records the approval a person's answer gives. Only in a session the host says is attended, only for a call the pre-tool
// hook noted, only for a question that is, field for field, the one `approvalQuestion` prints now, and only for the answer
// Approve. Returns the plan files approved.
export function approveFromAnswer(payload, { env = process.env, now = new Date() } = {}) {
  const input = payload?.tool_input ?? payload?.toolInput;
  const response = payload?.tool_response ?? payload?.toolResponse;
  if (env.CLAUDE_CODE_SESSION_ATTENDED !== '1' || !approvalQuestions(input).length) return [];
  const q = input.questions[0];
  const file = planOf(q.question);
  // The host adds the answers to the input it reports here, so the note is found by the questions alone.
  const key = askKey(payload, input);
  const noted = asked(env);
  if (!noted.includes(key)) return [];
  save(noted.filter((k) => k !== key), env);
  if (input.questions.length !== 1 || !file || response?.answers?.[q.question] !== APPROVE) return [];
  try {
    if (!isDeepStrictEqual(q, approvalQuestion(file, env))) return [];
    let by = 'unknown';
    try { by = execFileSync('git', ['config', 'user.name'], { cwd: path.dirname(file), env: cleanGitEnv(env), encoding: 'utf8' }).trim(); } catch { /* no name set */ }
    approvePlan(file, { by, now, env });
    return [file];
  } catch {
    return []; // a plan that cannot be read approves nothing; plan run stays stopped and names the command
  }
}
