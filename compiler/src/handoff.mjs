// Handoff check when a subagent stops (plan run-plan-efficiency step 4): validates the handoff a worker or reviewer returns
// (src/shared/delegation.md, "Handoff" and "Review"), saves the redacted text to a file, and leaves the parent a verdict
// line and the path.
//
// Host finding, read on 2026-12-24 from the Claude Code hooks reference, https://code.claude.com/docs/en/hooks, section
// "SubagentStop" (and "Stop decision control", which it refers to):
// - Carries: besides the common fields (session_id, transcript_path, cwd, permission_mode, hook_event_name), `stop_hook_active`,
//   `agent_id`, `agent_type`, `agent_transcript_path` and `last_assistant_message`, which "contains the text content of the
//   subagent's final response". So the handoff text is in the payload; the transcript is not read.
// - Can refuse: yes. "To keep the subagent running, return `decision: "block"` with a `reason` field ... The subagent receives that
//   text." Exit code 2 routes the same way, with stderr as the reason; this is the shape go-getter's stop gate already uses.
// - Cannot: the reference names no field that replaces the subagent's final message or hands text to the parent (the one
//   context field, `hookSpecificOutput.additionalContext`, goes to the subagent and keeps it running). So the parent still receives
//   the handoff as the subagent wrote it; the verdict line and the saved path are written to the state directory and read back with
//   `go-getter hook handoff-check --agent <id>`, which for a person also checks a text piped in with --stdin (an agent may only read the saved verdict).
// - The matcher is the agent type. Only Claude Code is confirmed; on any other host the check never refuses a stop.
//
// Who is checked: `agent_type` is matched against the adopted roster (agents.mjs). A role that writes owes the worker handoff and
// the review role owes the review reply; any other role (an explorer, a planner) answers its brief in its own words and is never
// checked. A type the roster does not know (a host's general agent, or no roster) is checked only when its reply is an attempt at
// one of the two formats: its first line starts with `result:` or with a review verdict word.
//
// `Data:` (a plan step's data class, plan.mjs FIELDS): the post-tool hook has no branch on a data class. It redacts secrets in
// every text and masks PII where the project adopted `builtin:redact-pii`, whatever the class. A handoff with a `Data:` line gets
// exactly that: the line is an ordinary field line, and the text is redacted and masked by the functions the post-tool hook calls.
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { restrictedValues, redactText } from './hook.mjs';
import { piiConfig, sessionKeyOf, maskPii } from './secrets/mask.mjs';
import { createPseudonymizer, sweepPseudonyms } from './secrets/pseudonyms.mjs';
import { activeRun, updateActive } from './runs/record.mjs';
import { STATE_DIR } from './telemetry/record.mjs';
import { readRoster } from './agents.mjs';
import { REVIEWER_LINES, REVIEW_FORMAT } from './runs/brief-format.mjs';

export const WORKER_LINES = 12;
export { REVIEWER_LINES };
export const HANDOFF_DIR = path.join(STATE_DIR, 'handoffs');
const REQUIRED = ['result', 'proven', 'next'];
const RESULT_WORDS = /^(DONE|PARTIAL|BLOCKED)\b/;
// `BLOCK\b` does not match BLOCKED, a worker's word. Emphasis marks around the verdict word are let through.
const REVIEW_WORDS = /^[\s*_`>#-]*(PASS|NOTES|BLOCK)\b/;
const FIELD = /^\s*(?:[-*]\s+)?`?([A-Za-z][A-Za-z0-9 ,_-]{0,39}?)`?\s*:\s+(\S.*)$/;
// The hosts whose subagent-stop event is confirmed to refuse a stop and return the reason to the subagent (see the header).
const CAN_REFUSE = new Set(['claude-code']);

// Pure. { ok, kind: 'worker' | 'reviewer', lines, limit, reasons }. The reasons name fields and line numbers, never the text.
// The kind is the caller's, else a reply that opens with a review verdict word or comes from a reviewer agent type is a reviewer's.
export function checkHandoff(text, { kind, agentType } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim());
  const as = kind ?? (REVIEW_WORDS.test(lines[0] ?? '') || /review/i.test(agentType ?? '') ? 'reviewer' : 'worker');
  const limit = as === 'reviewer' ? REVIEWER_LINES : WORKER_LINES;
  const reasons = [];
  if (!lines.length) return { ok: false, kind: as, lines: 0, limit, reasons: ['empty handoff'] };
  if (as === 'reviewer') {
    if (!REVIEW_WORDS.test(lines[0])) reasons.push('does not start with PASS | NOTES | BLOCK');
  } else {
    const fields = new Map();
    const loose = [];
    lines.forEach((l, i) => {
      const m = FIELD.exec(l);
      if (!m) loose.push(i + 1);
      else if (!fields.has(m[1].trim().toLowerCase())) fields.set(m[1].trim().toLowerCase(), m[2]);
    });
    for (const f of REQUIRED) if (!fields.has(f)) reasons.push(`missing field ${f}`);
    if (fields.has('result') && !RESULT_WORDS.test(fields.get('result'))) reasons.push('result does not start with DONE | PARTIAL | BLOCKED');
    if (loose.length === 1) reasons.push(`line ${loose[0]} is not \`field: value\``);
    else if (loose.length) reasons.push(`lines ${loose.slice(0, 3).join(', ')}${loose.length > 3 ? ` (+${loose.length - 3})` : ''} are not \`field: value\``);
  }
  if (lines.length > limit) reasons.push(`${lines.length} lines, limit ${limit}`);
  return { ok: !reasons.length, kind: as, lines: lines.length, limit, reasons };
}

// The text as the post-tool hook would leave it: restricted values and secret patterns redacted, then PII masked with the
// session's pseudonyms where the project masks PII. `redactions` is a count, never what was replaced.
export function redactHandoff(project, text, payload = {}) {
  const r = redactText(String(text ?? ''), restrictedValues(project));
  const pii = piiConfig(project);
  if (!pii) return { text: r.text, redactions: r.count };
  const pseudonymizer = createPseudonymizer(project, sessionKeyOf(payload));
  try {
    const m = maskPii(r.text, { classes: pii.classes, pseudonymizer });
    return { text: m.text, redactions: r.count + Object.values(m.kinds).reduce((a, n) => a + n, 0) };
  } finally {
    pseudonymizer.close();
    sweepPseudonyms(project);
  }
}

// The contract an agent type carries: 'worker' | 'reviewer' | 'none' (a roster role without one) | 'unknown' (not a roster role).
export function contractOf(project, agentType) {
  let role;
  try {
    role = readRoster(project)?.roles.find((r) => r.id === agentType);
  } catch {
    role = null; // an unreadable roster names no role
  }
  if (!role) return 'unknown';
  if (role.access === 'write') return 'worker';
  return role['task-class'] === 'review' ? 'reviewer' : 'none';
}

// Whether a reply from an agent of unknown type is an attempt at the worker or the review format.
const ATTEMPT = /^[\s*_`>#-]*result\s*:/i;
const attemptKind = (text) => {
  const first = String(text ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
  return REVIEW_WORDS.test(first) ? 'reviewer' : ATTEMPT.test(first) ? 'worker' : null;
};

// A file name from a host's id: nothing that can leave the handoff directory.
const keyOf = (id) => String(id ?? 'default').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64) || 'default';

const verdictLine = (verdict, rel, state) => {
  const why = verdict.reasons.join('; ');
  const head = verdict.ok ? 'ok' : state === 'accepted' ? `bad, accepted after one send-back (${why})` : `bad (${why})`;
  return `handoff: ${head}, ${verdict.kind}, ${verdict.lines}/${verdict.limit} lines, ${rel}`;
};

// Redacts, checks and saves: the text in `<key>.md`, the verdict line beside it in `<key>.verdict` (what the parent reads). An
// earlier text of the same key (the reply before a send-back) is kept as `<key>.<round>.md`, listed in `earlier`; the line still ends with the latest path.
function record(project, key, text, payload, options, state) {
  const safe = redactHandoff(project, text, payload);
  const verdict = checkHandoff(safe.text, options);
  const rel = path.join(HANDOFF_DIR, `${key}.md`);
  mkdirSync(path.join(project, HANDOFF_DIR), { recursive: true });
  const earlier = [];
  const round = (n) => path.join(HANDOFF_DIR, `${key}.${n}.md`);
  let n = 1;
  while (existsSync(path.join(project, round(n)))) earlier.push(round(n++));
  if (existsSync(path.join(project, rel))) {
    renameSync(path.join(project, rel), path.join(project, round(n)));
    earlier.push(round(n));
  }
  const line = verdictLine(verdict, rel, state?.(verdict));
  writeFileSync(path.join(project, rel), safe.text.endsWith('\n') ? safe.text : `${safe.text}\n`);
  writeFileSync(path.join(project, HANDOFF_DIR, `${key}.verdict`), `${line}\n`);
  return { verdict, path: rel, earlier, line, redactions: safe.redactions };
}

// The key of a check the parent ran itself. A host id never holds a dot (`keyOf`), so it is never the key of a hook's check: a text
// piped in under an agent's id cannot replace the verdict the hook saved for that agent.
const parentKey = (agent) => `${keyOf(agent)}.parent`;

// The saved verdict line of a subagent: the hook's own when it checked the subagent, else the parent's own check of it, or null.
export function savedVerdict(project, agent) {
  for (const key of [keyOf(agent), parentKey(agent)]) {
    try {
      const line = readFileSync(path.join(project, HANDOFF_DIR, `${key}.verdict`), 'utf8').trim();
      if (line) return line;
    } catch {
      // not saved under this key
    }
  }
  return null;
}

// The check for a text the parent holds (a host with no subagent-stop event, or one that cannot refuse): no send-back. Saved as
// `<id>.parent.md` and `<id>.parent.verdict`, beside and never over the hook's `<id>.md` and `<id>.verdict`.
export function parentCheck(project, text, { agent, kind } = {}) {
  return record(project, parentKey(agent), text, {}, { kind });
}

// Decision for a host's subagent-stop event. Only inside an active run, and only for an agent that owes a format (see the header):
// anyone else is not checked, saved or refused. A stop with no final text is recorded for the parent and never refused.
// A bad handoff is sent back once per subagent (the count lives in the run record, with the run's other counters), then accepted
// with a warning. { block: false, checked: false } | { block, checked: true, verdict, path, earlier, line, redactions, reason?, warned? }.
export function evaluateSubagentStop(project, payload, { host, env = process.env } = {}) {
  const text = payload?.last_assistant_message;
  const run = activeRun(project, { env });
  if (!run) return { block: false, checked: false };
  const contract = contractOf(project, payload.agent_type);
  const kind = contract === 'unknown' ? attemptKind(text) : contract === 'none' ? null : contract;
  if (!kind) return { block: false, checked: false };
  const key = keyOf(payload.agent_id ?? payload.session_id);
  if (typeof text !== 'string') {
    // Nothing to check or save, and nothing a second reply would mend: the parent is told, the subagent stops.
    const limit = kind === 'reviewer' ? REVIEWER_LINES : WORKER_LINES;
    const verdict = { ok: false, kind, lines: 0, limit, reasons: ['the host gave no final text'] };
    const line = verdictLine(verdict, 'none');
    mkdirSync(path.join(project, HANDOFF_DIR), { recursive: true });
    writeFileSync(path.join(project, HANDOFF_DIR, `${key}.verdict`), `${line}\n`);
    return { block: false, checked: true, warned: true, verdict, path: null, earlier: [], line, redactions: 0 };
  }
  const sent = run.counters?.handoffSentBack?.[key] ?? 0;
  // `stop_hook_active` is the host saying it already continued this subagent on a stop hook: never a second refusal, even if the count was lost.
  const again = sent >= 1 || payload.stop_hook_active === true;
  const refuse = CAN_REFUSE.has(host) && !again;
  const saved = record(project, key, text, payload, { kind }, (v) => (!v.ok && again ? 'accepted' : null));
  if (saved.verdict.ok) return { block: false, checked: true, ...saved };
  if (!refuse) return { block: false, checked: true, warned: true, ...saved };
  const counted = updateActive(project, (r) => {
    const counters = (r.counters ??= { attempts: {}, denials: {} });
    counters.handoffSentBack = { ...counters.handoffSentBack, [key]: sent + 1 };
    return sent + 1;
  }, { env });
  if (!counted) return { block: false, checked: true, warned: true, ...saved }; // a count that cannot be kept must not refuse twice
  const format = saved.verdict.kind === 'reviewer'
    ? REVIEW_FORMAT
    : `at most ${WORKER_LINES} lines of \`field: value\`, with \`result\` (DONE | PARTIAL | BLOCKED), \`proven\` and \`next\`; detail goes in a file named in \`detail\``;
  const reason = `go-getter handoff check: ${saved.verdict.reasons.join('; ')}. Reply again with only the handoff: ${format}. This is asked once.`;
  return { block: true, checked: true, reason, ...saved };
}

// Host answer: exit 2 with the reason on stderr refuses the stop and reaches the subagent; a warning is shown and refuses nothing.
export function respondSubagentStop(host, decision) {
  if (decision.block) return { code: 2, stdout: '', stderr: decision.reason };
  return { code: 0, stdout: '', stderr: decision.warned ? decision.line : '' };
}
