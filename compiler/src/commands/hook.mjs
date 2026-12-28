// go-getter hook pre-tool --host <id> [--project <dir>]: tier-2 runtime called by host hooks; reads the tool call on stdin.
// go-getter hook session-start --host <id>: prints the vendored capture/lint nudges (never blocks).
// pre-tool also routes delegations to a role (cost-routing pack): it sets the delegated model, or denies when no model is eligible;
// and wraps a host watcher command in `go-getter watch` (context pack, decision 0070).
// go-getter hook stop --host <id>: verification gate; blocks "done" while the adopted checks fail (bounded, then a human).
// go-getter hook post-tool --host <id>: redacts secrets and masks PII in the tool result where the host can replace it.
// go-getter hook user-prompt --host <id>: saves a release the user asked for in the chat (decision 0187); prints and blocks nothing.
// go-getter hook session-end --host <id>: deletes the session's pseudonym map (best effort; a 24-hour sweep backs it up).
// go-getter hook subagent-stop --host <id>: inside a run, checks the subagent's handoff; a bad one is sent back once (handoff.mjs).
// go-getter hook handoff-check [--agent <id>] [--stdin] [--reviewer|--worker]: the parent's side; with --agent prints the saved verdict
// and reads no stdin unless --stdin is given; without --agent, or with --stdin, checks the text on stdin.
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { evaluatePreTool, isReadOnlyTool, evaluateUserPrompt, respond, sessionNudges, hookRecord, evaluatePostTool, respondPostTool, evaluateSessionEnd } from '../hook.mjs';
import { recordQuietly } from '../telemetry/record.mjs';
import { evaluateStop, respondStop } from '../verify.mjs';
import { routeDelegation, routeRecord, respondRewrite } from '../routing/delegate.mjs';
import { wrapWatch } from '../watch.mjs';
import { recordHookError } from '../telemetry/block-outcome.mjs';
import { recordHostSpend } from '../spend/index.mjs';
import { poolSessionStart, poolSessionEnd } from '../pool/hooks.mjs';
import { beat } from '../pool/session.mjs';
import { hostContext } from '../pool/caller.mjs';
import { evaluateSubagentStop, respondSubagentStop, parentCheck, savedVerdict } from '../handoff.mjs';

// Without --project: the nearest ancestor of `from` that holds the project's go-getter state, else `from` itself.
function projectRootFrom(from) {
  for (let d = from; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.go-getter'))) return d;
    if (path.dirname(d) === d) return from;
  }
}

// Enforcement could not run (plan step H2, decision draft on fail-closed hooks). A call that can change state is blocked, with what
// failed, the one command that repairs it, and the route a person has; a read-only call passes. Metadata only: no command text.
function failClosed(host, project, payload, err, trigger) {
  const readOnly = payload && isReadOnlyTool(payload);
  recordQuietly(project, { event: 'pre-tool', host, outcome: 'fail', trigger });
  recordHookError(project, { hook: 'pre-tool', trigger, host });
  if (readOnly) return 0;
  const what = String(err?.message ?? err ?? 'unknown error').split('\n')[0].replaceAll(project, '.').slice(0, 200);
  const reason = [
    `go-getter: enforcement could not run (${what}); this call is blocked, not skipped.`,
    '  Fix: run `go-getter doctor` (it names the failing file), then repeat the call.',
    '  A person at the keyboard can let this one call through with `go-getter approvals allow <shape>`.',
  ].join('\n');
  const out = respond(host, { deny: true, reason });
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(`${out.stderr}\n`);
  return out.code;
}

// Where the session started, whatever directory its shell is in now.
const sessionHome = (fallback) => hostContext().projectDir ?? fallback;

const HANDOFF_USAGE = 'usage: go-getter hook handoff-check [--agent <id> [--stdin]] [--reviewer|--worker] < handoff text';

export default async function hookCommand({ root, args }) {
  const [event, ...rest] = args;
  let host;
  let project = process.cwd();
  let explicitProject = false;
  let agent;
  let kind;
  let fromStdin = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--host') host = rest[++i];
    else if (rest[i] === '--agent') agent = rest[++i];
    else if (rest[i] === '--stdin') fromStdin = true;
    else if (rest[i] === '--reviewer' || rest[i] === '--worker') kind = rest[i].slice(2);
    else if (rest[i] === '--project') {
      project = path.resolve(rest[++i]);
      explicitProject = true;
    }
  }
  if (event === 'session-start') {
    // The payload carries metadata only here (model, effort, resume token and cost estimates); a terminal stdin is skipped.
    let payload = {};
    try {
      if (!process.stdin.isTTY) payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
    } catch {
      // no or malformed payload: record without it
    }
    recordQuietly(project, hookRecord('session-start', host, payload));
    const text = sessionNudges(root, project);
    if (text) process.stdout.write(`${text}\n`);
    try {
      const pool = poolSessionStart(payload.cwd ? path.resolve(payload.cwd) : project, payload, process.env, { home: sessionHome(project) });
      if (pool) process.stdout.write(`${pool}\n`);
    } catch {
      // the pool never blocks a session from starting
    }
    return 0;
  }
  if (event === 'handoff-check') {
    // Run by the parent, not by a host: prints the verdict line (it ends with the saved path) and exits 1 on a bad handoff.
    // It is the one hook command an agent may run, so it takes only its own flags: `--project` would save a handoff under any
    // directory the agent can write, and the project is always the one the call is made in.
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--agent' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(rest[i + 1] ?? '')) i++;
      else if (!['--stdin', '--reviewer', '--worker'].includes(rest[i])) {
        console.error(`hook handoff-check: ${rest[i] === '--project' ? '--project is not taken: run it in the project whose handoff it checks' : rest[i] === '--agent' ? '--agent takes an id of letters, digits, _ and -' : `unknown argument ${rest[i]}`}\n${HANDOFF_USAGE}`);
        return 1;
      }
    }
    const dir = projectRootFrom(process.cwd());
    let text = '';
    try {
      // With --agent the saved verdict is the answer: stdin is read only on --stdin, so an open, silent pipe cannot hang the call.
      if ((fromStdin || !agent) && !process.stdin.isTTY) text = readFileSync(0, 'utf8');
    } catch {
      // no stdin: the saved verdict is the answer
    }
    const line = text.trim() ? parentCheck(dir, text, { agent, kind }).line : agent ? savedVerdict(dir, agent) : null;
    if (!line) {
      console.error(agent ? `hook handoff-check: no handoff is saved for ${agent}; read the handoff itself and apply the same limits` : HANDOFF_USAGE);
      return 1;
    }
    process.stdout.write(`${line}\n`);
    return line.startsWith('handoff: ok') ? 0 : 1;
  }
  if (!['pre-tool', 'post-tool', 'stop', 'subagent-stop', 'session-end', 'user-prompt'].includes(event) || !host) {
    console.error('usage: go-getter hook <pre-tool|post-tool|stop|subagent-stop|session-start|session-end|user-prompt> --host <id>');
    return 0; // never block on a misconfigured hook
  }
  let payload = {};
  try {
    payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch (e) {
    if (event === 'user-prompt') recordQuietly(project, { event: 'user-prompt', host, outcome: 'fail', trigger: 'unreadable-payload' });
    if (event !== 'pre-tool') recordHookError(project, { hook: event, trigger: 'unreadable-payload', host }); // pre-tool records it in failClosed
    if (event === 'pre-tool') return failClosed(host, project, null, new Error('the host sent a payload that is not JSON'), 'unreadable-payload');
    return 0;
  }
  // Policy comes from the project root, never from where the session's shell happens to be (`cd compiler` must not drop every guardrail).
  const dir = explicitProject ? project : projectRootFrom(payload.cwd ? path.resolve(payload.cwd) : project);
  if (event === 'user-prompt') {
    // One record per prompt, so a release request that did nothing can be told from a hook that never ran (no content, ever).
    recordQuietly(dir, { event: 'user-prompt', host, outcome: 'allowed' });
    try {
      await evaluateUserPrompt(dir, payload, host);
    } catch {
      // never blocks and prints nothing: the typed approval remains
      recordQuietly(dir, { event: 'user-prompt', host, outcome: 'fail', trigger: 'exception' });
      recordHookError(dir, { hook: 'user-prompt', trigger: 'exception', host });
    }
    return 0;
  }
  if (event === 'session-end') {
    try {
      const ended = poolSessionEnd(payload.cwd ? path.resolve(payload.cwd) : dir, payload, process.env, { home: sessionHome(dir) });
      if (ended) process.stderr.write(`${ended.line}\n`);
    } catch (err) {
      process.stderr.write(`go-getter pool: the session end failed (${String(err.message).split('\n')[0]})\n`);
    }
    // The pool goes first: the host may cut this hook off, and a slot left claimed stays so for hours.
    recordHostSpend(dir, host, payload);
    try {
      evaluateSessionEnd(dir, payload);
    } catch {
      // cleanup is best effort: the 24-hour sweep catches what this misses
    }
    return 0;
  }
  if (event === 'post-tool') {
    let result;
    try {
      result = evaluatePostTool(dir, payload);
    } catch {
      recordHookError(dir, { hook: 'post-tool', trigger: 'exception', host });
      return 0; // a broken hook fails open (decision 0019)
    }
    recordQuietly(dir, hookRecord('post-tool', host, payload, undefined, result.redactions, result.masked));
    recordHostSpend(dir, host, payload);
    const out = respondPostTool(host, result);
    if (out.stdout) process.stdout.write(out.stdout);
    return out.code;
  }
  if (event === 'subagent-stop') {
    let out;
    try {
      out = respondSubagentStop(host, evaluateSubagentStop(dir, payload, { host }));
    } catch {
      recordHookError(dir, { hook: 'subagent-stop', trigger: 'exception', host });
      return 0; // a broken check must never trap a subagent
    }
    if (out.stderr) process.stderr.write(`${out.stderr}\n`);
    return out.code;
  }
  if (event === 'stop') {
    recordHostSpend(dir, host, payload);
    let out;
    try {
      out = respondStop(host, await evaluateStop(dir, payload, { host }));
    } catch {
      recordHookError(dir, { hook: 'stop', trigger: 'exception', host });
      return 0; // a broken gate must never trap a session
    }
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(`${out.stderr}\n`);
    return out.code;
  }
  let decision;
  try {
    try {
      decision = evaluatePreTool(dir, payload, host);
    } catch {
      decision = evaluatePreTool(dir, payload, host); // go-getter's own fault is retried once before it blocks
    }
  } catch (e) {
    return failClosed(host, dir, payload, e, 'internal-error');
  }
  recordQuietly(dir, hookRecord('pre-tool', host, payload, decision));
  try {
    beat(payload.cwd ? path.resolve(payload.cwd) : dir, payload, { record: !decision.deny, home: sessionHome(dir) });
  } catch {
    // the heartbeat is best effort: it never changes the decision
  }
  if (!decision.deny) {
    let routed = null;
    try {
      routed = routeDelegation(dir, host, payload);
    } catch {
      // routing is an optimisation: a failure leaves the delegation as it was
    }
    if (routed?.route) recordQuietly(dir, routeRecord(host, routed.route, routed.handoffTokens));
    if (routed?.deny) {
      decision.deny = true;
      decision.reason = routed.reason;
    } else if (routed?.advisory) {
      process.stderr.write(`${routed.advisory}\n`);
    } else if (routed?.rewrite) {
      const rewritten = respondRewrite(host, routed.rewrite);
      process.stdout.write(rewritten.stdout);
      return rewritten.code;
    }
    let watched = null;
    try {
      watched = wrapWatch(project, host, payload);
    } catch {
      // a failed wrap leaves the watch as it was
    }
    if (!decision.deny && watched) {
      const rewritten = respondRewrite(host, watched.rewrite);
      process.stdout.write(rewritten.stdout);
      return rewritten.code;
    }
  }
  const out = respond(host, decision);
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(`${out.stderr}\n`);
  return out.code;
}
