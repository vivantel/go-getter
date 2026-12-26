// Shared tier-2 hook runtime: every host's pre-tool hook calls `go-getter hook pre-tool --host <id>`.
// Evaluates the project's tier-2 guardrail entries against the tool call and answers in the host's format.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import { collectEnforcement } from './enforce.mjs';
import { matchesAny } from './glob.mjs';
import { FIELDS } from './telemetry/schema.mjs';
import { patternsOf } from './checks/builtin/deny-path.mjs';
import { adoptedData, packageCapabilities } from './governance.mjs';
import { driftNudge } from './manifest.mjs';
import { matchGated, gateArgs, isRegexExtra, isApprovable, GATED_TOOLS } from './gate.mjs';
import { stateCheck } from './gate-state.mjs';
import { listWorktrees } from './worktree.mjs';
import { stopKey, stopReason, logStop } from './gate-stop.mjs';
import { settlePending, addPendingApproval, approvePending } from './telemetry/approval-pending.mjs';
import { recordApproval } from './telemetry/record.mjs';
import { namedFix, addPendingBlock, settleBlocks } from './telemetry/block-outcome.mjs';
import { cleanGitEnv, defaultBranch } from './git-env.mjs';
import { goGetterCommand, goGetterCall, parseSimpleCommand } from './invocation.mjs';
import { shellOperands, commandWords, unwrapWords } from './shell.mjs';
import { parseRunArgs, sharedApproved } from './secrets/use.mjs';
import { approved as personallyApproved, addPending, storeDir, relativeSecretPath, addPendingShape, takePendingShape, addShape, shapeApproved, addSessionGrant, revokeSessionGrant } from './secrets/approvals.mjs';
import { isolationRefusal, writePaths, refusalReason } from './pool/gate.mjs';
import { shapeAllowance, trackerWriteInRun } from './runs/shapes.mjs';

import { MAX_MESSAGE_CHARS } from './grant-intent.mjs';
import { activeRun, noteEvent, noteSkipped, noteCall, noteHostAsk, hostAnswerAvailable, useHostAnswer, isRunPlan } from './runs/record.mjs';
import { addItem } from './runs/queue.mjs';
import { readPlan } from './plan.mjs';
import { approvalRefusal } from './plan-approval.mjs';
import { approvalAskRefusal, approveFromAnswer } from './plan-question.mjs';
import { readEffects } from './work/effects.mjs';
import { mcpDenial, mcpCall, isReadTool, mcpShapeId, secretKinds } from './mcp.mjs';
import { MCP_SHAPE } from './gate.mjs';
import { fileSet } from './secrets/fileset.mjs';
import { checkpointBeforeCommand, checkpointConfig } from './checkpoint-trigger.mjs';
import { createCheckpoint } from './checkpoint.mjs';
import { hostOp } from './hosts/registry.mjs';
import { redactionRegexes } from './secrets/patterns.mjs';
import { piiConfig, sessionKeyOf, maskPii } from './secrets/mask.mjs';
import { createPseudonymizer, cleanupSession, sweepPseudonyms } from './secrets/pseudonyms.mjs';

const METADATA = new Set(['session_id', 'transcript_path', 'cwd', 'hook_event_name', 'permission_mode', 'model', 'model_id', 'model_params', 'conversation_id', 'generation_id', 'cursor_version', 'workspace_roots', 'user_email', 'turn_id', 'tool_use_id', 'agent_id', 'agent_type', 'prompt_id', 'scratchpad_dir', 'effort']);

// Prose fields of the tools go-getter knows, by kind: they carry text for a model or a file body, never a path to reach.
// Every other field of a known tool is still scanned, so an unexpected field only adds false positives.
const PROSE = {
  file: ['content', 'contents', 'file_text', 'old_string', 'new_string', 'oldString', 'newString', 'old_str', 'new_str', 'edits'],
  shell: ['description'],
  search: ['pattern'],
  fetch: ['prompt'],
  websearch: ['query'],
  delegate: ['prompt', 'description', 'message', 'summary'],
  ask: ['questions'],
  skill: ['args'],
  todo: ['todos'],
  memory: ['fact'],
};
// Tool names (lowercased) of every host the shared runtime serves, mapped to their kind. A name not listed is unknown:
// all of its input is scanned. Shell commands stay tokenised whole, so a restricted name anywhere in one is denied.
// Codex, Cursor and Copilot names are confirmed by fact 0031; their argument field names mostly are not.
const TOOLS = {
  // file read, write and edit tools; `apply_patch` carries its patch (paths included) in `command`, scanned whole
  read: 'file', write: 'file', edit: 'file', multiedit: 'file', notebookedit: 'file', read_file: 'file', write_file: 'file',
  replace: 'file', read_many_files: 'file', view: 'file', create: 'file', str_replace_editor: 'file', delete: 'file',
  apply_patch: 'file',
  // shell tools
  bash: 'shell', shell: 'shell', run_shell_command: 'shell', powershell: 'shell',
  // content search: the pattern is a regex over file bodies; the path, glob and include fields are scanned
  grep: 'search', search_file_content: 'search', grep_search: 'search', rg: 'search',
  // web fetch and web search
  webfetch: 'fetch', web_fetch: 'fetch', websearch: 'websearch', google_web_search: 'websearch', web_search: 'websearch',
  // delegation to another agent
  agent: 'delegate', task: 'delegate', spawn_agent: 'delegate', sendmessage: 'delegate',
  // questions put to the user and skill arguments are text, not paths a tool opens (the `skill` name is still scanned)
  askuserquestion: 'ask', skill: 'skill',
  todowrite: 'todo', write_todos: 'todo', update_todo: 'todo', save_memory: 'memory',
};

// Tools that only read or ask: when enforcement cannot run they still pass (plan step H2).
const READ_ONLY_TOOLS = new Set(['read', 'read_file', 'read_many_files', 'view', 'grep', 'grep_search', 'search_file_content', 'rg', 'glob', 'ls', 'list_directory', 'list_dir', 'webfetch', 'web_fetch', 'websearch', 'web_search', 'google_web_search', 'askuserquestion', 'todowrite', 'write_todos', 'update_todo', 'skill']);
export const isReadOnlyTool = (payload) => READ_ONLY_TOOLS.has(String(payload?.tool_name ?? payload?.toolName ?? '').toLowerCase());

const toolName = (payload) => {
  const name = payload.tool_name ?? payload.toolName;
  return typeof name === 'string' ? name : undefined;
};

// The tool input: the host's input field (Copilot sends `toolArgs` as JSON text), else the payload without metadata.
function toolInput(payload) {
  const input = payload.tool_input ?? payload.toolInput ?? payload.args ?? payload.toolArgs;
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch {
      return input;
    }
  }
  return input ?? Object.fromEntries(Object.entries(payload).filter(([k]) => !METADATA.has(k)));
}

// Strings a tool call could use to reach a path: the input values of the tool, minus the prose fields of a known tool,
// split into shell-ish tokens. An unknown tool has every input value scanned.
export function candidatePaths(payload, project) {
  let source = toolInput(payload);
  const kind = TOOLS[toolName(payload)?.toLowerCase()];
  if (kind && source && typeof source === 'object' && !Array.isArray(source)) {
    source = Object.fromEntries(Object.entries(source).filter(([k]) => !PROSE[kind].includes(k)));
  }
  // A shell command is read for what it really names (decision 0126); one that cannot be read is scanned as text, below.
  let operands = null;
  if (kind === 'shell') {
    const command = shellText(payload);
    operands = typeof command === 'string' ? shellOperands(command) : null;
    if (operands && source && typeof source === 'object' && !Array.isArray(source)) source = Object.fromEntries(Object.entries(source).filter(([k]) => k !== 'command' && k !== 'cmd'));
    else if (operands && typeof source === 'string') source = undefined;
  }
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(source);
  const tokens = new Set();
  for (const raw of operands ?? []) {
    const rel = path.isAbsolute(raw) && project ? path.relative(project, raw) : raw;
    tokens.add(rel.replace(/^\.\//, ''));
  }
  for (const s of strings) {
    for (const raw of s.split(/[\s"'`;|&<>()=,]+/)) {
      if (!raw) continue;
      const rel = path.isAbsolute(raw) && project ? path.relative(project, raw) : raw;
      tokens.add(rel.replace(/^\.\//, ''));
    }
  }
  return [...tokens];
}

// Access modes of restricted patterns (decision 0072) from `go-getter.restricted-modes` ("use:<pattern>, sink:<pattern>").
// A pattern not listed, or listed under both modes, is `deny`.
export function restrictedModes(project) {
  const modes = new Map();
  for (const entry of String(adoptedData(project, 'restricted-modes') ?? '').split(',')) {
    const m = /^(use|sink):(\S+)$/.exec(entry.trim());
    if (m) modes.set(m[2], modes.has(m[2]) && modes.get(m[2]) !== m[1] ? 'deny' : m[1]);
  }
  return modes;
}

// A path's mode: `deny` if a restricted pattern it matches is `deny` or its patterns disagree.
function modeOf(file, patterns, modes) {
  const found = new Set(patterns.filter((p) => matchesAny(file, [p])).map((p) => modes.get(p) ?? 'deny'));
  return found.size === 1 ? [...found][0] : 'deny';
}

// The access mode of a project file (a path relative to the project root): `deny` unless every restricted pattern it
// matches is `use` (or every one is `sink`). A file no restricted pattern matches is `deny` too: it is not a secret to pass.
export function pathMode(project, file) {
  const patterns = restrictedPatterns(project).filter((p) => matchesAny(file, [p]));
  return patterns.length ? modeOf(file, patterns, restrictedModes(project)) : 'deny';
}

// `run` or `put` when the call is a shell command that is exactly one simple command running `go-getter secret run|put <args>`, from
// wherever go-getter is installed (the project runner, a user-level install, npx, `node <entry>`; decision 0126): no pipe,
// list, redirect, substitution or expansion, so nothing else runs in it, and quoted arguments are fine. Never a substring match.
const SECRET_MODE = { run: 'use', put: 'sink' };
export function secretSubcommand(payload, project = process.cwd()) {
  if (TOOLS[toolName(payload)?.toLowerCase()] !== 'shell') return undefined;
  const command = toolInput(payload)?.command;
  if (typeof command !== 'string') return undefined;
  const call = goGetterCommand(command, { cwd: project });
  const [group, sub] = call?.args ?? [];
  return group === 'secret' && Object.hasOwn(SECRET_MODE, sub) ? sub : undefined;
}

// The secret path and the command of a `go-getter secret run` call, or null: { path, words }.
function runCall(command, project) {
  const call = goGetterCommand(command, { cwd: project });
  const [group, sub, ...rest] = call?.args ?? [];
  if (group !== 'secret' || sub !== 'run') return null;
  const parsed = parseRunArgs(rest);
  if (parsed.error) return null;
  try {
    return { path: relativeSecretPath(project, parsed.from ?? parsed.file), words: parsed.command };
  } catch {
    return null;
  }
}

// What a `go-getter secret run|put` call may name: paths of its mode in its command. Null for any other call. For `run`, the
// secret path itself is allowed only when the command is approved to use it (the project's shared list for a `use` path, or the
// user's own approval while the command's code is unchanged, decision 0126); an unapproved first use is asked or handed over.
function exemption(project, payload) {
  const sub = secretSubcommand(payload, project);
  if (!sub) return null;
  const command = toolInput(payload).command;
  const modes = restrictedModes(project);
  const call = sub === 'run' ? runCall(command, project) : null;
  const approved = Boolean(call && (sharedApproved(project, call.path, call.words.join(' '), modes) || personallyApproved(project, call.words, call.path)));
  return { mode: SECRET_MODE[sub], modes, names: new Set(candidatePaths({ tool_name: 'bash', tool_input: { command } }, project)), call, approved };
}

// Hosts with a native ask rule prompt the human themselves (decision 0094), so the hook gates only the others (and, on every host, the `/regex/` extras, which have no native rule).
let capabilities;
const hasNativeAsk = (host) => Boolean((capabilities ??= packageCapabilities())[host]?.permissions?.ask);
// Decision 0159 item 3: on a host whose capability says `gateFloor`, a state-dependent command runs after a checkpoint instead of stopping
// (the git hooks and the checkpoint are the floor); the other gated commands keep their stop.
const hasGateFloor = (host) => Boolean((capabilities ??= packageCapabilities())[host]?.hooks?.gateFloor);
// Whether the host's pre-tool hook can ask the person to approve a call (facts 0003 to 0008): only where the capability says so.
const canPrompt = (host) => Boolean((capabilities ??= packageCapabilities())[host]?.hooks?.askPreTool);

// The command of a shell tool call as text: a Codex-style argv of `sh -c <script>` is its script.
function shellCommand(payload) {
  if (TOOLS[toolName(payload)?.toLowerCase()] !== 'shell') return undefined;
  const input = toolInput(payload);
  const command = typeof input === 'string' ? input : input?.command ?? input?.cmd;
  if (Array.isArray(command)) return /^-\w*c$/.test(command[1] ?? '') ? String(command.at(-1)) : command.join(' ');
  return typeof command === 'string' ? command : undefined;
}

// A shell call's command as text for reading it word by word: a Codex-style argv keeps its words (each quoted), except
// `sh -c <script>`, which is its script.
function shellText(payload) {
  if (TOOLS[toolName(payload)?.toLowerCase()] !== 'shell') return undefined;
  const input = toolInput(payload);
  const command = typeof input === 'string' ? input : input?.command ?? input?.cmd;
  if (!Array.isArray(command)) return typeof command === 'string' ? command : undefined;
  if (/^-\w*c$/.test(command[1] ?? '')) return String(command.at(-1));
  return command.map((w) => `'${String(w).replace(/'/g, `'\\''`)}'`).join(' ');
}

// A guarded thing named inside a substitution or wrapper is refused, not read (there is deliberately no shell grammar here: every
// attempt to model one let through something). The rule only adds refusals to what the checks above and below decide.
const SUBSTITUTION = /\$\(|`|[<>]\(/;
const SHELL_NAME = /(?<![\w.-])(?:(?:ba|da|z|k|a|mk|rba|fi|c|tc)?sh|su|flock|script|busybox|python[23]?|node|perl|ruby|SHELL\}?)(?![\w.-])/;
const C_FLAG = /(?<!\S)-(?=[A-Za-z]*[ce])[A-Za-z]+(?!\S)/; // -c, and the -e of an interpreter
// Text fed to a shell through a pipe (also behind `env` and the like), from /dev/stdin, or split by `env -S`.
const FED_SHELL = /\|&?\s*(?:(?:[^\s|]*\/)?(?:env|sudo|command|exec|nohup)\s(?:[^|;&\n]*\s)?)?(?:[^\s|]*\/)?(?:ba|da|z|k)?sh(?![\w.-])|(?<![\w./-])(?:source|\.)\s+\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)|(?<![\w.-])env\s+(?:-\S+\s+)*(?:-[A-Za-z]*S|--split-string)/;
// `then` anywhere after the first `first` of the same simple command. Linear, unlike one pattern with a gap between the two.
const follows = (text, first, then) => {
  for (const part of text.split(/[\n;|&]/)) {
    const head = first.exec(part);
    const tail = head && then.exec(part.slice(head.index + head[0].length));
    if (tail) return `${head[0]}${tail.input.slice(0, tail.index)}${tail[0]}`;
  }
  return null;
};
// Matched on the text with quotes and backslashes removed, so a split spelling (`go'-getter'`) is still a name. No pattern may
// backtrack more than linearly: a slow guard is one a host times out.
const unquote = (text) => text.replace(/\\\n/g, '').replace(/\$(?=['"])/g, '').replace(/['"\\]/g, '');
const GUARDED = [
  (t) => /go-getter(?:\.mjs)?(?:[@#]\S*)?(?:\s+(?:-\S+|\d*>\S+))*\s+(?:hook|approvals\s+(?:add|allow|revoke)|plan\s+(?:approve|queue\s+answer|run|next|start|drive)|run\s+start)(?![\w-])/.exec(t)?.[0],
  (t) => follows(t, /(?<![\w.-])claude(?=\s)/, /(?<!\S)(?:-c|-r|--continue|--resume|--session-id|--fork-session)(?![\w-])/),
  (t) => follows(t, /(?<![\w-])(?:rm|mv|cp|tee|truncate|dd|ln|touch|chmod|chown|patch|rsync|unlink|shred|install|sed\s+-i|perl\s+-\w*i)(?=\s)/, /docs\/(?:guardrails|decisions)(?![\w-])/),
  (t) => />\s*[^\s>]*docs\/(?:guardrails|decisions)(?![\w-])/.exec(t)?.[0],
];
const guardedName = (text) => {
  const bare = unquote(text);
  for (const find of GUARDED) {
    const name = find(bare);
    if (name) return name;
  }
  return null;
};
const isWrapped = (text) => {
  const bare = unquote(text);
  return SUBSTITUTION.test(text) || FED_SHELL.test(bare) || Boolean(follows(bare, /(?<![\w.-])(?:ba|da|z|k)?sh(?![\w.-])/, /<</)) || /(?<![\w.-])eval\s/.test(bare) || (C_FLAG.test(bare) && SHELL_NAME.test(bare));
};
// Programs that only print or record their arguments.
const inertWords = ([program, sub]) => ['echo', 'grep', 'rg'].includes(program) || (program === 'git' && ['commit', 'log', 'grep', 'show', 'diff'].includes(sub));
// Exact heredoc shapes whose quoted-delimiter body is only text: a commit message, a pull request body, a file written by `cat`.
const HEREDOC = /^\s*(?:(?<sub>(?:(?:git add [\w./ -]+&& )?git commit(?: (?:-a|-s|--amend|--no-verify))* -a?m|gh pr create(?: (?:--draft|--fill|(?:--title|-t|--base|--head) (?:"[^"$`\\]*"|'[^']*'|[\w./:-]+)))* (?:--body|-b)) "\$\(cat )<<'(?<a>\w+)'|cat >>? ?[\w./~-]+ <<'(?<b>\w+)'|cat <<'(?<c>\w+)' >>? ?[\w./~-]+)$/;
function inertText(command) {
  const [first, ...lines] = command.trim().split('\n');
  const head = HEREDOC.exec(first)?.groups;
  if (head) {
    const end = lines.indexOf(head.a ?? head.b ?? head.c);
    return end >= 0 && lines.slice(end + 1).join('\n').trim() === (head.sub ? ')"' : '');
  }
  const parsed = parseSimpleCommand(command);
  return parsed.simple && inertWords(parsed.words);
}

const PLAIN_WORD = /^[\w@%+=:,./~#-]+$/;
// The text of a shell call that holds a substitution or wrapper, or is an argument array the shell reading cannot vouch for; else null.
function wrappedText(payload) {
  if (TOOLS[toolName(payload)?.toLowerCase()] !== 'shell') return null;
  const input = toolInput(payload);
  let command = typeof input === 'string' ? input : input?.command ?? input?.cmd;
  if (Array.isArray(command)) {
    const words = command.map(String);
    // plain words mean the same as a command line; `[shell, -c, script]` is how a host sends a command line
    if (words.every((w) => PLAIN_WORD.test(w))) command = words.join(' ');
    else if (words.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/.test(words[0]) && /^-l?c$/.test(words[1])) command = words[2];
    else return inertWords(words) ? null : words.join(' ');
  }
  return typeof command === 'string' && isWrapped(command) && !inertText(command) ? command : null;
}

const RUN_DIRECTLY = 'inside a substitution, a -c or eval string, or an argument array, which the guard does not read; run it directly as a command of its own (no $(...), backticks, sh -c or wrapper), where it is judged as usual. If it is only text (a message, a search), put it in a file (git commit -F <file>) or use the file read or search tool.';

function wrappedRefusal(payload) {
  const command = wrappedText(payload);
  const name = command && guardedName(command);
  return name ? `blocked: "${name.slice(0, 80)}" is named ${RUN_DIRECTLY}` : null;
}

// The gate on wrapped text: with the quoting gone, every word that can start a gated command is matched as the start of one.
// A person is asked where the host can ask; elsewhere the call is refused.
function wrappedGate(entry, payload, host) {
  const command = host && wrappedText(payload);
  if (!command) return null;
  const args = gateArgs(entry.parsed.args);
  const extras = args.extra.filter((x) => !isRegexExtra(x)).map((x) => x.trim().split(/\s+/)[0]);
  const heads = args.extra.some(isRegexExtra) ? null : new Set([...GATED_TOOLS, ...extras]);
  const bare = unquote(command);
  let hit = args.goGetter.find((sub) => new RegExp(`go-getter(?:\\.mjs)?\\s+${sub.split(' ').join('\\s+')}(?![\\w-])`).test(bare));
  if (hit) hit = `go-getter ${hit}`;
  const seen = new Set();
  for (const part of bare.replace(/[,[\]{}]/g, ' ').split(/[\n;|&()<>`]|\$\(/)) {
    if (hit) break;
    const words = part.split(/\s+/).filter(Boolean).map((w) => w.replace(/^(?:-S|--split-string=)/, ''));
    for (let i = 0; i < words.length && !hit; i++) {
      if (heads && !heads.has(words[i].split('/').pop())) continue;
      const candidate = words.slice(i, i + 200).join(' ').slice(0, 2000);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (matchGated(candidate, args).length) hit = candidate;
    }
  }
  if (!hit) return null;
  const text = hit.slice(0, 80);
  if (canPrompt(host)) return { deny: false, ask: true, guardrail: entry.guardrail, approvalAction: 'wrapped-command', reason: `go-getter: "${text}" is a gated command ${RUN_DIRECTLY} Approve this call as it is?` };
  return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: "${text}" is a gated command named ${RUN_DIRECTLY}` };
}

// The scripts an argv call may hand to a shell: each is judged as a command too, not only the last element.
function argvScripts(payload) {
  const input = toolInput(payload);
  const command = input?.command ?? input?.cmd;
  if (TOOLS[toolName(payload)?.toLowerCase()] !== 'shell' || !Array.isArray(command)) return [];
  const words = command.map(String);
  if (!words.some((w) => C_FLAG.test(w)) || !words.some((w) => SHELL_NAME.test(path.basename(w)))) return [];
  const judged = shellCommand(payload);
  return words.slice(1).filter((w) => !w.startsWith('-') && w !== judged);
}

// The worktree a command moves into first (`cd <dir> && ...`) when it is a worktree of this repository and the command
// changes directory nowhere else, so the state of the commands after it can be read there; null otherwise.
function worktreeCd(command, project) {
  const m = /^\s*cd\s+("[^"$`\\]+"|'[^']+'|[^\s;&|<>()$`\\"']+)\s*(?:&&|;)\s*/.exec(command);
  if (!m || /(?:^|[;&|(]\s*)(?:cd|pushd)\s/.test(command.slice(m[0].length))) return null;
  try {
    const target = realpathSync(path.resolve(project, m[1].replace(/^(["'])(.*)\1$/, '$2')));
    return listWorktrees(project).some((t) => t.path === target) ? target : null;
  } catch {
    return null;
  }
}

// `{ command, class }` when a `gate-command` entry gates this call on this host, else null. Without a known host the call
// is not gated: whether the host prompts natively cannot be told. A host with native ask rules prompts for the catalog and
// the prefix extras; a `/regex/` extra has no native rule there, so the hook gates only those.
function gatedCommand(entry, payload, host, project) {
  if (!host) return null;
  const command = shellCommand(payload);
  if (!command) return null;
  const args = gateArgs(entry.parsed.args);
  let hit;
  try {
    // A stateful entry has no native rule, so the hook judges it on every host: it passes when the repository state makes it safe.
    // A respelled command (absolute path, wrapper, quoted verb, git global flag) is not seen by the native globs, so the hook judges it too.
    const hits = hasNativeAsk(host)
      ? [...matchGated(command, { classes: [], extra: args.extra.filter(isRegexExtra) }), ...matchGated(command, { ...args, extra: [] }).filter((h) => h.stateful || h.respelled)]
      : matchGated(command, args);
    const dir = worktreeCd(command, project);
    const moved = !dir && /(?:^|[;&|(]\s*)(?:cd|pushd)\s/.test(command);
    for (const h of hits) {
      const state = h.stateful ? (moved ? { safe: false, why: 'the command changes directory first, so the state it acts on cannot be read (start the command with `cd <worktree> &&`, or send the stateful step as its own command, to have it judged)' } : stateCheck(h.id, h.segment, dir ?? project)) : null;
      if (state?.safe) continue;
      hit = { ...h, why: state?.why };
      break;
    }
  } catch (e) {
    // An invalid pattern must not switch the gate off: the caller fails closed (plan step H2).
    throw new Error(`guardrail ${entry.guardrail}: ${e.message}`, { cause: e });
  }
  if (!hit) return null;
  const key = hit.stateful ? stopKey(hit.id, command, hit.why, project) : undefined;
  // A person approved this exact case before (same command, same state): it runs, and the pass is logged.
  if (key && shapeApproved(project, key)) {
    logStop(project, host, { taskClass: hit.id, outcome: 'allowed', trigger: 'remembered' });
    return null;
  }
  return { command: command.length > 200 ? `${command.slice(0, 200)}…` : command, raw: command, id: hit.id, key, class: hit.class, stateful: Boolean(hit.stateful), why: hit.why };
}

// A gate-command entry's go-getter subcommands (`plan issue create`) are gated by what a call runs (decision 0126), whichever way
// go-getter is installed or typed. A host whose hook can ask gets a prompt; a host with native ask rules relies on the globs apply
// wrote for the usual spellings; any other host hands over. Null when the call is not one of them.
function identityGate(project, entry, payload, host) {
  if (!host) return null;
  const subs = gateArgs(entry.parsed.args).goGetter;
  const command = shellCommand(payload);
  if (!subs.length || typeof command !== 'string') return null;
  const decide = (text, sub) => {
    if (canPrompt(host)) return { deny: false, ask: true, guardrail: entry.guardrail, approvalAction: 'outward-identity', reason: `go-getter ${sub} writes outside this machine: approve "${text}"?` };
    if (hasNativeAsk(host)) return null;
    return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: "${text}" is an outward command and needs a human; ask the user to run it themselves` };
  };
  const parsed = commandWords(command);
  if (!parsed) {
    // unreadable: the conservative reading of the text
    const sub = subs.find((x) => new RegExp(x.split(' ').join('\\s+')).test(command));
    return sub ? decide(command.length > 200 ? `${command.slice(0, 200)}…` : command, sub) : null;
  }
  for (const words of parsed) {
    const call = goGetterCall(words, { cwd: project });
    const sub = call && subs.find((x) => x.split(' ').every((w, i) => call.args[i] === w));
    if (sub && ['plan issue comment', 'plan issue close'].includes(sub) && trackerWriteInRun(project, call.args)) continue; // a step of the active run
    if (sub) return decide(words.join(' '), sub);
  }
  return null;
}

// A `use` path may be named only by a call that is exactly `go-getter secret run`, and a `sink` path only by one that is
// exactly `go-getter secret put` (decisions 0072 and 0107); every other call that names one is denied like a `deny` path.
// Starting is not the gated act (decision 0186, amending 0130 item 1): the authority is the person's one approval of the plan plus the
// project's `run-grants` answer, which the CLI reads. An agent's `run start` passes only as one plain command naming a plan under
// docs/plans whose Approval line says approved, with no flag but --through and --hours. Returns the refusal, or null to allow.
function agentStartRefusal(project, command, args) {
  const ask = 'ask the user to run it themselves (a person may start any run) or to approve the plan once: ! go-getter plan approve <plan>';
  if (commandWords(command)?.length !== 1 || !/^[A-Za-z0-9_@%+=:,./~ \t-]+$/.test(command)) return `blocked: go-getter run start is allowed for an agent only as one plain command (no chain, quote, redirection or substitution); ${ask}`;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--through' || args[i] === '--hours') {
      const v = args[++i];
      if (v === undefined || v.startsWith('-') || (args[i - 1] === '--hours' && !(Number(v) > 0))) return `blocked: go-getter run start ${args[i - 1]} needs a value; ${ask}`;
    } else if (args[i].startsWith('-')) return `blocked: go-getter run start ${args[i]} widens or changes what the run may do (the grants come from the project's run-grants answer), so a person runs it; ${ask}`;
    else positional.push(args[i]);
  }
  if (positional.length !== 1) return `blocked: go-getter run start takes one plan; ${ask}`;
  const plans = path.join(project, 'docs', 'plans');
  const file = path.resolve(project, positional[0]);
  if (path.dirname(file) !== plans || !file.endsWith('.md') || !existsSync(file)) return `blocked: an agent starts a run only on a plan file in docs/plans; ${ask}`;
  // The store entry approves, never the Approval line in the file (an agent can edit that): decision 0186.
  let why;
  try { why = approvalRefusal(file); } catch { why = 'the plan cannot be read'; }
  if (why) return `blocked: ${why}`;
  return null;
}

// The drive's form of the rule above: one plain command, one approved plan, `--host` and `--max-concurrent` only. A variable that
// replaces the session binary or hides the agent session is refused.
function agentDriveRefusal(project, command, args) {
  const ask = 'ask the user to run it themselves';
  if (/GO_GETTER_DRIVE|\b(?:CLAUDECODE|OPENCODE|CURSOR_AGENT|GEMINI_CLI|CODEX_SANDBOX)\b/.test(command)) return `blocked: go-getter plan drive takes no environment change from an agent; ${ask}`;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--host' || args[i] === '--max-concurrent') i++;
    else if (args[i].startsWith('-')) return `blocked: go-getter plan drive ${args[i]} changes what its sessions may do, so a person runs it; ${ask}`;
    else rest.push(args[i]);
  }
  return agentStartRefusal(project, command, rest)?.replace('go-getter run start', 'go-getter plan drive') ?? null;
}

// The location of the approvals store and the flags that resume or name a host session: a command that sets the first points
// go-getter at a store the agent wrote, and one that uses the second submits a prompt into this very session.
const STORE_LOCATION = /\b(?:GO_GETTER_HOME|XDG_STATE_HOME)\+?=/;
const SESSION_REUSE = /^(?:-c|-r|--continue|--resume(?:=.*)?|--session-id(?:=.*)?|--fork-session)$/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

// The one shape in which an agent may run `go-getter hook`: the whole raw command text is `go-getter hook handoff-check --agent <id>`
// plus `--reviewer` or `--worker` (a repeated flag is harmless, the last wins), on one line, alone. It only prints a verdict the host's hook saved. No input is piped in
// and no other command may stand beside it: every piped form tried so far let the shell run a hidden command (a substitution the
// reader resolves to an empty word; `printf -v 'x[$(...)]'`, whose subscript bash expands inside single quotes). It is matched on
// the raw text, not on the parsed words, and holds nothing the shell expands, so the words the shell runs are the words written.
const HANDOFF_CHECK_ONLY = /^[ \t]*go-getter[ \t]+hook[ \t]+handoff-check(?=(?:[ \t]+\S+)*[ \t]+--agent[ \t])(?:[ \t]+(?:--agent[ \t]+[A-Za-z0-9][A-Za-z0-9_-]{0,63}|--reviewer|--worker))+[ \t]*$/;

// The simple commands of `command` with wrappers stripped, and those inside `sh -c '...'` and `eval ...` bodies (to a depth), or
// null when a body that names go-getter cannot be read.
function effectiveCommands(command, depth = 0) {
  const lists = commandWords(command);
  if (!lists) return /go-getter/.test(command) && (depth || /\b(?:approvals|approve|hook|run\s+start|plan\s+(?:run|drive))\b/.test(command)) ? null : [];
  const out = [];
  for (const words of lists) {
    const eff = unwrapWords(words);
    if (!eff.length) continue;
    out.push(eff);
    const name = path.basename(eff[0]);
    const flag = SHELLS.has(name) ? eff.findIndex((x, i) => i > 0 && /^-[A-Za-z]*c$/.test(x)) : -1;
    const body = flag > 0 ? eff[flag + 1] : name === 'eval' ? eff.slice(1).join(' ') : undefined;
    if (typeof body === 'string' && depth < 4) {
      const inner = effectiveCommands(body, depth + 1);
      if (inner === null) return null;
      out.push(...inner);
    }
  }
  return out;
}

// Why a call may not change or open the user's approvals or run record, or null: only a person adds or revokes an approval or starts or ends a run (a forged approval would let
// any command use a secret), and the store is not for tools to open.
function approvalsStoreRefusal(project, payload) {
  const command = shellCommand(payload);
  if (typeof command === 'string') {
    if (STORE_LOCATION.test(command)) return 'blocked: GO_GETTER_HOME and XDG_STATE_HOME decide where the approvals live, so a person sets them; ask the user to run the command themselves';
    const commands = effectiveCommands(command);
    if (commands === null) return 'blocked: this command runs go-getter through a script that cannot be read, so it cannot be told from a forged approval; run go-getter directly or ask the user to run it';
    for (const words of commands) {
      if (path.basename(words[0]) === 'claude' && words.slice(1).some((a) => SESSION_REUSE.test(a))) return 'blocked: resuming or naming a host session from a tool call would submit a prompt as the user in this session; ask the user to run it themselves';
      let call = goGetterCall(words, { cwd: project });
      let wrapped = false;
      // `go-getter watch [--until done] -- <command>` runs the command after `--`: look at that one too.
      for (let guard = 0; call?.args[0] === 'watch' && guard < 3; guard++) {
        const dash = call.args.indexOf('--');
        call = dash < 0 ? null : goGetterCall(unwrapWords(call.args.slice(dash + 1)), { cwd: project });
        wrapped = true;
      }
      // The one exception is `hook handoff-check`, the parent's own command (delegation.md, Parent): it takes no host payload and, in the
      // exempt shape, only prints a saved verdict. Only in its exact shape (HANDOFF_CHECK_ONLY), and never for a subagent, which could
      // check a text in another agent's name. Every other word after `hook`, and none, is a host event.
      const handoffCheck = call?.args[1] === 'handoff-check' && !wrapped && !isSubagentCall(payload) && HANDOFF_CHECK_ONLY.test(command);
      if (call?.args[0] === 'hook' && !handoffCheck) return 'blocked: go-getter hook <event> is run by the host with the host\'s own payload; an agent running it could forge what the host reports';
      if (call?.args[0] === 'approvals' && ['add', 'allow', 'revoke'].includes(call.args[1])) return `blocked: go-getter approvals ${call.args[1]} changes what an agent may do without asking, so a person runs it; ask the user to run it themselves`;
      // The one plan approval is a person's (decision 0155 item 1): an agent that approved its own plan would start every step.
      if (call?.args[0] === 'plan' && call.args[1] === 'approve') return 'blocked: a person approves a drafted plan (decision 0155); ask the user to run: ! go-getter plan approve <plan>';
      // A blocking queue item is the owner's question: an agent that answered it would unblock its own run (plan step S6).
      // The owner's answer given through the host's question tool is a person's answer: while such asks outnumber the answers recorded, the
      // agent records it (a person at the prompt chose the option; the agent only writes it down).
      if (call?.args[0] === 'plan' && call.args[1] === 'queue' && call.args[2] === 'answer') {
        if (hostAnswerAvailable(activeRun(project))) {
          try { useHostAnswer(project); } catch { /* counting never changes the decision */ }
        } else return 'blocked: an owner-queue item is answered by the person at the question tool (the run then records it) or by them directly: ! go-getter plan queue answer <id> <choice>';
      }
      // A run changes what an agent may do without asking (decision 0130): a person starts and ends it.
      // `plan start --auto` and `plan stop` are the same acts as `run start` and `run end` (draft decision plan-autonomy).
      const runStart = (call?.args[0] === 'run' && call.args[1] === 'start') || (call?.args[0] === 'plan' && call.args[1] === 'start' && call.args.includes('--auto'));
      // `plan run` (and the deprecated plain `plan next` and `plan next --auto`) opens a run when none is active and otherwise only continues it:
      // opening is the same act as `run start`, continuing is allowed, and `--grant` is a person's either way.
      const actsAsRun = call?.args[0] === 'plan' && (call.args[1] === 'run' || (call.args[1] === 'next' && (!call.args.includes('--json') || call.args.includes('--auto'))));
      if (actsAsRun) {
        const runArgs = call.args.slice(2).filter((a) => a !== '--auto');
        const active = activeRun(project);
        // Naming another plan can open a run (a reused worktree replaces the one left behind), so it is checked as a start; the
        // branch is not consulted here, since the same command line may switch it first.
        const named = runArgs.filter((a, i) => !a.startsWith('--') && !['--through', '--hours'].includes(runArgs[i - 1]));
        // A name may be typed from the root or from the shell's own directory; the CLI checks the file again before replacing.
        const dirs = [project, ...(typeof payload?.cwd === 'string' ? [payload.cwd] : [])];
        const continuing = !!active && named.every((a) => dirs.some((dir) => isRunPlan(active, project, dir, a)));
        const why = call.args.includes('--grant') ? 'blocked: go-getter plan run --grant widens what the run may do (the grants come from the project\'s run-grants answer), so a person runs it; ask the user to run it themselves'
          : wrapped ? 'blocked: go-getter plan run is allowed for an agent only as a plain command, not under go-getter watch; ask the user to run it themselves or to approve the plan once: ! go-getter plan approve <plan>'
          : continuing ? null : agentStartRefusal(project, command, runArgs.filter((a) => a !== '--json'));
        if (why) return why;
      } else if (runStart) {
        const why = wrapped ? 'blocked: go-getter run start is allowed for an agent only as a plain command, not under go-getter watch; ask the user to run it themselves or to approve the plan once: ! go-getter plan approve <plan>' : agentStartRefusal(project, command, call.args.slice(2).filter((a) => a !== '--auto'));
        if (why) return why;
      }
      // `plan drive` starts model sessions that write and commit, so an agent starts it as it starts a run, on an approved plan, and
      // passes no host argument.
      if (call?.args[0] === 'plan' && call.args[1] === 'drive') {
        const why = wrapped ? 'blocked: go-getter plan drive is allowed for an agent only as a plain command, not under go-getter watch; ask the user to run it themselves' : agentDriveRefusal(project, command, call.args.slice(2));
        if (why) return why;
      }
      // Ending a run only removes authority, so any actor may do it (plan step S7); starting and widening stay with the approval.
    }
  }
  const store = storeDir();
  const inStore = (abs) => abs === store || abs.startsWith(`${store}${path.sep}`);
  const refusal = 'blocked: the approvals store is changed by a person only; go-getter approvals list shows it';
  for (const token of candidatePaths(payload, project)) {
    if (inStore(token.startsWith('~/') ? path.join(os.homedir(), token.slice(2)) : path.resolve(project, token))) return refusal;
  }
  // Operands resolve against the directory the shell is in at that point, so `cd <dir> && cp x approvals.json` is read as the file it is.
  const command2 = shellCommand(payload);
  if (typeof command2 === 'string') {
    const commands = effectiveCommands(command2) ?? [];
    const walked = walkCwd(commands, project);
    for (const { words, cwd } of walked) {
      if (INTERPRETERS.has(path.basename(words[0])) && STORE_FILES.test(words.slice(1).join(' '))) return refusal;
      if (words.slice(1).some((w) => !w.startsWith('-') && inStore(w.startsWith('~/') ? path.join(os.homedir(), w.slice(2)) : path.resolve(cwd, w)))) return refusal;
    }
    // A redirect target is not among the words: read every operand of the command from each directory the shell was in.
    for (const op of shellOperands(command2) ?? []) {
      for (const cwd of new Set([project, ...walked.map((c) => c.cwd)])) {
        if (inStore(op.startsWith('~/') ? path.join(os.homedir(), op.slice(2)) : path.resolve(cwd, op))) return refusal;
      }
    }
  }
  return null;
}

// The files of the approvals store, named by an inline script (`node -e`, `python -c`) whose paths are built at run time.
const STORE_FILES = /\b(?:approvals|pending)\.json\b/;
const INTERPRETERS = new Set(['node', 'nodejs', 'python', 'python3', 'perl', 'ruby', 'php', 'deno', 'bun']);

// The simple commands in order, each with the directory the shell is in when it runs (`cd`, `pushd` and `popd` move it).
function walkCwd(commands, project) {
  let cwd = project;
  const stack = [];
  const out = [];
  for (const words of commands) {
    const name = path.basename(words[0]);
    if (name === 'cd' || name === 'pushd') {
      const target = words.slice(1).find((w) => !w.startsWith('-'));
      if (name === 'pushd') stack.push(cwd);
      cwd = target === undefined ? os.homedir() : path.resolve(cwd, target.startsWith('~') ? path.join(os.homedir(), target.slice(1)) : target);
    } else if (name === 'popd') cwd = stack.pop() ?? cwd;
    out.push({ words, cwd });
  }
  return out;
}

// The first use of a secret by a command that is not approved: ask the person where the host can (leaving a pending record that
// `secret run` promotes if the person says yes), otherwise hand over.
function firstUse(project, call, host, guardrail) {
  const text = call.words.join(' ');
  if (!canPrompt(host)) {
    return { deny: true, guardrail, reason: `blocked by guardrail ${guardrail}: "${text}" is not approved to use ${call.path}; ask the user to approve it by running: go-getter approvals add ${call.path} -- ${text}` };
  }
  let files = [];
  try {
    addPending(project, call.words, call.path);
    files = fileSet(call.words, project).files;
  } catch {
    // a pending record that cannot be written means the run will be refused, which is safe
  }
  const shown = files.slice(0, 6).join(', ') + (files.length > 6 ? `, and ${files.length - 6} more` : '');
  return { deny: false, ask: true, guardrail, approvalAction: 'secret-path-first-use', reason: `go-getter would run "${text}" with ${call.path} in its environment (values are scrubbed from its output and never shown to the agent).${files.length ? ` It runs ${files.length} file${files.length === 1 ? '' : 's'}: ${shown}.` : ''} Approving also remembers it until those files change.` };
}

// Outward shapes a remembered approval or an active run may allow (decision 0130). Null when this call is not governed that way
// (another command is gated too, the host cannot ask, or no shape is grantable): the ordinary gate applies. `{ allow: true }`
// when every outward command in the call is a grantable shape that is allowed now; otherwise, on a host whose hook can ask, a
// prompt naming why (first use of the shape, or the precondition that failed).
function shapeGate(project, entry, payload, host) {
  if (!host) return null;
  const command = shellCommand(payload);
  const args = gateArgs(entry.parsed.args);
  if (typeof command !== 'string' || !command || !args.grantable.length) return null;
  let hits;
  try {
    hits = matchGated(command, { classes: args.classes, extra: args.extra, free: args.free, channels: args.channels, provider: args.provider, all: true }); // every segment: two merges in one command are two checks
  } catch {
    return null;
  }
  if (!hits.length || hits.some((h) => !args.grantable.includes(h.id))) return null;
  const verdicts = hits.map((h) => ({ id: h.id, ...shapeAllowance(project, h.id, h.segment ?? command, { session: payload.session_id }) }));
  if (verdicts.every((v) => v.allowed)) return { allow: true };
  const unlisted = verdicts.find((v) => v.firstUse);
  if (unlisted) {
    const denied = unforeseenShape(project, entry, unlisted.id, command.length > 200 ? `${command.slice(0, 200)}…` : command);
    if (denied) return denied;
  }
  if (!canPrompt(host)) return null;
  const text = command.length > 200 ? `${command.slice(0, 200)}…` : command;
  const failed = verdicts.find((v) => v.reason);
  if (failed) return { deny: false, ask: true, guardrail: entry.guardrail, approvalAction: failed.id, reason: `go-getter: "${text}" is allowed without asking, but ${failed.reason}. Approve this one?` };
  // First use: remember the shape if the person says yes (the post-tool hook promotes it once the call ran).
  for (const v of verdicts.filter((x) => x.firstUse)) {
    try {
      addPendingShape(project, v.id, command);
    } catch {
      // not remembered: the person is asked again next time, which is safe
    }
  }
  const ids = verdicts.filter((v) => v.firstUse).map((v) => v.id).join(', ');
  return { deny: false, ask: true, guardrail: entry.guardrail, approvalAction: verdicts[0].id, reason: `go-getter: approve "${text}"? Approving remembers ${ids} for this project until revoked (go-getter approvals revoke), and its preconditions (green checks, default branch, a step of the run) are checked at each use.` };
}

// MCP tool classes (decision 0138 item 2). A tool the project marked read is free; any other tool is a write, decided like an outward
// shape: a run's grant or a remembered approval allows it, else the person is asked where the hook can ask and told what to run where
// it cannot. Applies only to an entry with a `reads` argument and a host that shows the server (fact 0036).
function mcpClassGate(project, entry, name, host) {
  if (entry.parsed.args?.reads === undefined) return null;
  const call = mcpCall(name);
  if (!call?.server || isReadTool(call, entry.parsed.args)) return null;
  const id = mcpShapeId(call);
  const text = `${call.server} ${call.tool}`;
  if (!MCP_SHAPE.test(id)) return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: MCP tool "${text}" has a name go-getter cannot approve once; mark it read or ask the user to use it another way` };
  const verdict = shapeAllowance(project, id, name);
  if (verdict.allowed) return null;
  if (verdict.firstUse) {
    const denied = unforeseenShape(project, entry, id, text);
    if (denied) return denied;
  }
  if (host && canPrompt(host)) {
    try {
      addPendingShape(project, id, name);
    } catch {
      // not remembered: the person is asked again next time, which is safe
    }
    return { deny: false, ask: true, guardrail: entry.guardrail, approvalAction: 'mcp-write', reason: `go-getter: MCP tool "${text}" is not marked read. Approving remembers ${id} for this project until revoked (go-getter approvals revoke ${id}); the server must stay on the allowlist.` };
  }
  return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: MCP tool "${text}" is not marked read and needs a human; ask the user to mark it read in the project's answer or to run: go-getter approvals allow ${id}` };
}

// After a call the hook asked about has run, the person said yes: remember its shape.
function promoteShapes(project, payload) {
  const command = shellCommand(payload) ?? (mcpCall(toolName(payload))?.server ? toolName(payload) : undefined);
  if (typeof command !== 'string' || !command) return;
  for (let id = takePendingShape(project, command); id; id = takePendingShape(project, command)) addShape(project, id, {});
}

// The step of the active run in progress, else the first pending one of its range (where a denied call is counted), or undefined.
function currentRunStep(project, run) {
  const plan = readPlan(path.join(project, run.plan));
  return plan.steps.find((s) => run.steps.includes(s.id) && s.state === 'in progress') ?? plan.steps.find((s) => run.steps.includes(s.id) && s.state === 'pending');
}

// A command shape the start sheet did not list, used inside a run (plan step S7): denied, never asked, queued once as a `default` item that
// recommends skipping, and the step that needed it is skipped so the run goes on with another. Null when no run is active.
function unforeseenShape(project, entry, id, text) {
  try {
    const run = activeRun(project);
    if (!run) return null;
    const current = currentRunStep(project, run);
    const added = addItem(project, { class: 'default', question: `The command shape ${id} is not on the start sheet; allow it for this run?`, options: ['skip', 'grant'], recommendation: 'skip', proceeds: 'steps that need it are skipped; the run goes on with the others', shape: id, ...(current ? { step: current.id } : {}) });
    if (current) noteSkipped(project, current.id, id);
    const queued = added?.item?.id;
    return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: "${text}" uses the command shape ${id}, which the plan's start sheet does not list, so the run does not ask a person mid-run; it is queued${queued ? ` as ${queued}` : ''} and${current ? ` step ${current.id} is skipped` : ' nothing waits on it'}; carry on with go-getter plan run, and a person can grant it later with: go-getter plan queue answer ${queued ?? '<id>'} grant` };
  } catch {
    return null;
  }
}

// A denial inside a run is counted against the step in progress, by guardrail id (decision 0130 item 8); best effort.
function recordDenial(project, result) {
  try {
    const run = activeRun(project);
    if (!run) return;
    const current = currentRunStep(project, run);
    if (current) noteEvent(project, 'denial', current.id, /guardrail ([a-z0-9-]+)/.exec(result.reason ?? '')?.[1] ?? 'hook');
  } catch {
    // counting must never change the decision
  }
}

// Raw commands a go-getter verb covers (decision 0157): `verbs="git-push=go-getter ship,pr-merge=go-getter ship"` maps catalog ids to the
// verb that replaces them. A call that runs one is denied with the verb named; the verb itself never matches (it pushes and merges from
// its own process, not through the host), and a person may still run the raw command themselves (at the prompt, `! <command>`).
export const redirectVerbs = (args = {}) =>
  new Map(String(args.verbs ?? '').split(',').map((x) => x.trim().split('=').map((y) => y.trim())).filter(([id, verb]) => id && verb));

function redirectedCommand(entry, payload, stopped = new Set()) {
  const command = shellCommand(payload);
  if (typeof command !== 'string' || !command.trim()) return null;
  const verbs = redirectVerbs(entry.parsed.args);
  if (!verbs.size) return null;
  const hits = matchGated(command, { classes: ['irreversible', 'outward'] });
  // A destructive form (`git push --force`) is not what the verb does: it stays with the gate.
  if (hits.some((h) => h.class === 'irreversible')) return null;
  // Not while the gate stops that verb itself: the redirect would only move the stop.
  const hit = hits.find((h) => verbs.has(h.id) && !stopped.has(verbs.get(h.id).replace(/^go-getter /, '')));
  if (!hit) return null;
  const text = command.length > 120 ? `${command.slice(0, 120)}…` : command;
  return { deny: true, guardrail: entry.guardrail, reason: `blocked by guardrail ${entry.guardrail}: "${text}" is covered by \`${verbs.get(hit.id)}\`; run that instead (it checks, takes a checkpoint, pushes, opens the pull request, waits for CI${verbs.get(hit.id) === 'go-getter ship' ? ' and merges on green' : ''}). A person may still run the raw command themselves with "! <command>".` };
}

// Raw tracker writes (guardrail tracker-writes-follow-the-answer): `gh issue create|comment|close|edit|delete|reopen` and a `gh api` write
// to an issue or issue-comment endpoint (`repos/<o>/<r>/issues[/N][/comments[/N]]` with -X POST|PATCH|PUT|DELETE or a -f/-F/--field/--input
// body, which makes gh POST) outside `go-getter plan issue`. `-R`/`--repo` may precede the verb. `go-getter plan issue` runs `gh` from its
// own process, so the verb never reaches the host hook. Reads (`gh issue view|list`, `gh api` with GET) pass. Other `gh api` writes are not covered here.
const GH_HEAD = '^gh(?:\\s+(?:-R\\s*\\S+|--repo(?:=|\\s+)\\S+))*';
const RAW_TRACKER_WRITE = `/${GH_HEAD}\\s+issue\\s+(?:create|comment|close|edit|delete|reopen)(?:\\s|$)/`;
const RAW_TRACKER_API = `/${GH_HEAD}\\s+api(?=\\s)(?=.*\\s["']?/?repos/[^/\\s]+/[^/\\s]+/issues(?:/\\d+)?(?:/comments(?:/\\d+)?)?["']?(?:\\s|$))(?=.*(?:\\s-X\\s*(?:POST|PATCH|PUT|DELETE)|\\s--method(?:=|\\s+)(?:POST|PATCH|PUT|DELETE)|\\s(?:-f|-F|--field|--raw-field|--input)(?:\\s|=)))(?!.*(?:\\s-X\\s*GET|\\s--method(?:=|\\s+)GET))/i`;
export const rawTrackerWrite = (command) => (matchGated(command, { classes: [], extra: [RAW_TRACKER_WRITE, RAW_TRACKER_API] }).length ? command : null);

// The guardrail a decision names: set by the code that decided it, else the id in a `blocked by guardrail <id>` reason.
const decidedBy = (result) => result.guardrail ?? /guardrail ([a-z0-9-]+)/.exec(result.reason ?? '')?.[1];

// Whether a hook payload comes from a subagent rather than the parent session. Claude Code names the subagent in the payload (`agent_id`,
// `agent_type`); a host that does not is counted as the parent (plan step S12 checks each host on a real run).
export const isSubagentCall = (payload) => Boolean(payload && (payload.agent_id || payload.agent_type || payload.subagent_id || payload.isSidechain || payload.is_sidechain));

export function evaluatePreTool(project, payload, host) {
  const session = payload?.session_id;
  const command = shellCommand(payload) ?? toolName(payload);
  settlePending(project, { session, command, host }); // what an earlier ask in this session left open is now answered or expired
  // The parent's own tool calls are counted in the run record for the context stop (plan step S11). A call that carries a subagent's identity
  // is not the parent's. Best effort: counting never changes the decision.
  try {
    if (!isSubagentCall(payload)) noteCall(project, { transcript: payload?.transcript_path });
  } catch {
    // ignore
  }
  let result = decidePreTool(project, payload, host);
  for (const script of argvScripts(payload)) {
    if (result.deny) break;
    const inner = decidePreTool(project, { ...payload, tool_input: { command: script } }, host);
    if (inner.deny || (inner.ask && !result.ask)) result = inner;
  }
  settleBlocks(project, { session, command, allowed: !result.deny, host }); // what an earlier denial led to
  if (result.deny) recordDenial(project, result);
  if (result.deny || result.ask) {
    const guardrail = decidedBy(result);
    const { fix, verb } = namedFix(result.reason);
    logStop(project, host, { taskClass: result.stopClass ?? guardrail ?? 'hook', outcome: result.deny ? 'blocked' : 'escalated', trigger: result.deny ? 'deny' : 'ask', guardrail, hook: 'pre-tool', fix });
    const block = { guardrail: guardrail ?? 'unknown', hook: 'pre-tool', fix };
    // An ask waits for a person: its answer is recorded as an approval once it is known (telemetry/approval-pending.mjs).
    if (result.ask) addPendingApproval(project, { session, command, action: result.approvalAction ?? result.stopClass, host, block });
    else addPendingBlock(project, { session, command, ...block, verb, host });
  }
  return result;
}

// A release the user asks for in the chat (decision 0187). Called by the host's user-prompt hook with the submitted prompt: when the whole
// prompt is a release request and the session is one a person sits at, saves the parsed request (never the text). Prints and blocks nothing.
function remoteHead(project) {
  const base = defaultBranch(project);
  if (!base.known) return null;
  try {
    const out = execFileSync('git', ['ls-remote', 'origin', `refs/heads/${base.name}`], { cwd: project, encoding: 'utf8', timeout: 5000, env: { ...cleanGitEnv(process.env), GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
    return /^([0-9a-f]{40})\s/.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function evaluateUserPrompt(project, payload, host, env = process.env, { run } = {}) {
  const message = payload?.prompt;
  // The model call below runs `claude` in this project: its own hooks must not read the prompt it was given as the user's.
  if (env.GO_GETTER_CLASSIFIER) return { recorded: false };
  return grantFromPrompt(project, payload, host, env, run);
}

// The shape ids the project's gate lets a person grant (`grantable=`), which go-getter approves at all.
function grantableShapes(project) {
  return [...new Set(collectEnforcement(project).filter((e) => e.tier === 2 && e.parsed?.kind === 'builtin' && e.parsed.id === 'gate-command').flatMap((e) => gateArgs(e.parsed.args).grantable))].filter(isApprovable);
}

// A short message that grants or withdraws permission for the session ("merge PRs from now on", plan step H13). Only an attended session
// counts; the model is asked only when the project lets some shape be granted, and its closed answer is the only thing recorded:
// shape ids and the session, never the words.
async function grantFromPrompt(project, payload, host, env, run) {
  const message = payload?.prompt;
  const session = payload?.session_id;
  if (typeof message !== 'string' || message.trim().length < 3 || message.length > MAX_MESSAGE_CHARS || message.trimStart().startsWith('/')) return { recorded: false };
  if (env.CLAUDE_CODE_SESSION_ATTENDED !== '1' || typeof session !== 'string' || !session) return { recorded: false };
  const shapes = grantableShapes(project);
  if (!shapes.length) return { recorded: false };
  const note = (outcome, trigger) => logStop(project, host, { taskClass: 'session-grant', outcome, trigger });
  const { interpretGrant } = await import('./grant-intent.mjs');
  const { lastAgentText } = await import('./release-intent.mjs');
  const read = interpretGrant({ project, message, context: lastAgentText(payload.transcript_path), shapes, run });
  if (read.action === 'grant') return addSessionGrant(project, session, read.shapes), note('allowed', 'granted'), { recorded: true };
  if (read.action === 'revoke') return revokeSessionGrant(project, session, read.shapes), note('allowed', 'revoked'), { recorded: true };
  return { recorded: false };
}

// A raw tool that docs/effects.md maps to a real-world effect (decision 0180 item 5): a shell command whose program, or an MCP/host tool whose name, is a
// mapped tool is denied with the verb named. `go-getter act` calls the tool from its own process, so the verb never matches here.
function rawEffectTool(project, payload) {
  const rows = readEffects(project).filter((r) => r.tool);
  if (!rows.length) return null;
  const command = shellCommand(payload);
  const name = toolName(payload);
  const commands = typeof command === 'string' ? effectiveCommands(command) ?? [] : [];
  return rows.find((r) => (name && name === r.tool) || commands.some((w) => path.basename(w[0]) === r.tool.split(/\s+/)[0])) ?? null;
}

// Policy files an agent cannot edit on its own (plan step H4): an active guardrail and an accepted decision are what the hook
// reads live, so an agent that rewrote one (`status: superseded`, a `free=` entry) would switch its own limit off. Built in, not a
// guardrail of the project, so removing the guardrail file cannot lift it. A new or draft file is open; a person approves the rest.
const POLICY_FILES = [{ dir: 'docs/guardrails', status: /^(?:active)$/ }, { dir: 'docs/decisions', status: /^(?:accepted|active)$/ }];
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'write_file', 'replace', 'create', 'str_replace_editor', 'delete', 'apply_patch']);
const WRITER_COMMANDS = new Set(['rm', 'mv', 'cp', 'tee', 'install', 'truncate', 'dd', 'ln', 'touch', 'chmod', 'chown', 'patch', 'ed', 'rsync', 'unlink', 'shred']);

// Copy-like commands write only their destination: the last operand, or the `-t`/`--target-directory` one. Their sources are read.
const COPIERS = new Set(['cp', 'install', 'rsync', 'ln']);
function writtenOperands(base, args) {
  if (!COPIERS.has(base)) return args;
  const t = args.findIndex((a) => /^(?:-t|--target-directory)$/.test(a));
  if (t >= 0 && args[t + 1] !== undefined) return [args[t + 1]];
  const eq = args.find((a) => a.startsWith('--target-directory='));
  if (eq) return [eq.slice('--target-directory='.length)];
  const operands = args.filter((a) => !a.startsWith('-'));
  return operands.length ? [operands.at(-1)] : [];
}

function policyFile(project, abs) {
  const rel = path.relative(project, abs).split(path.sep).join('/');
  const hit = POLICY_FILES.find((p) => path.dirname(rel) === p.dir && rel.endsWith('.md') && !rel.endsWith('INDEX.md'));
  if (!hit) return null;
  try {
    const head = readFileSync(abs, 'utf8').split('\n').slice(0, 20);
    const status = head.find((l) => /^status:/.test(l))?.replace(/^status:\s*/, '').replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
    return status && hit.status.test(status) ? rel : null;
  } catch {
    return null; // a file that does not exist yet is a new one
  }
}

function policyWriteRefusal(project, payload, host) {
  const name = toolName(payload)?.toLowerCase();
  const command = shellCommand(payload);
  let hit = null;
  if (typeof command === 'string') {
    const commands = effectiveCommands(command);
    if (commands === null) return null; // approvalsStoreRefusal already stops a body that cannot be read
    // a redirect to /dev/null writes nothing (`2>/dev/null` on a read must not make its operands look written)
    const redirect = /(?:^|[^<>=&|-])>>?(?![&(])/.test(command.replace(/(?:\d|&)?>>?\s*\/dev\/null\b/g, ' '));
    const resolve = (w, cwd) => path.resolve(cwd, w.startsWith('~/') ? path.join(os.homedir(), w.slice(2)) : w);
    for (const { words, cwd } of walkCwd(commands, project)) {
      const base = path.basename(words[0]);
      const writes = redirect || WRITER_COMMANDS.has(base) || ((base === 'sed' || base === 'perl') && words.some((w) => /^(?:-[A-Za-z]*i|--in-place)/.test(w))) || (INTERPRETERS.has(base) && words.some((w) => /^-[A-Za-z]*[ec]$/.test(w)));
      if (!writes) continue;
      const args = writtenOperands(base, words.slice(1));
      const text = args.join(' ');
      for (const w of [...args, ...(INTERPRETERS.has(base) ? text.split(/[\s"'`;|&<>()=,]+/) : [])]) {
        if (w && !w.startsWith('-') && (hit = policyFile(project, resolve(w, cwd)))) break;
      }
      if (hit) break;
    }
    // a redirect target is not among the words; look at every operand of the command from where the shell ends
    if (!hit && redirect) {
      const cwds = walkCwd(commands, project).map((c) => c.cwd);
      for (const op of shellOperands(command) ?? []) {
        for (const cwd of new Set([project, ...cwds])) if (!hit && (hit = policyFile(project, resolve(op, cwd)))) break;
      }
    }
  } else if (WRITE_TOOLS.has(name)) {
    for (const t of candidatePaths(payload, project)) if (!hit && (hit = policyFile(project, path.resolve(project, t)))) break;
  }
  if (!hit) return null;
  const why = `${hit} is a policy file (an active guardrail or an accepted decision), so a person changes it`;
  return canPrompt(host)
    ? { deny: false, ask: true, stopClass: 'policy-write', reason: `go-getter: this call changes ${why}. Approve it only if you asked for this change.` }
    : { deny: true, stopClass: 'policy-write', reason: `blocked: ${why}; ask the user to make the change or to run it with "! <command>".` };
}

function decidePreTool(project, payload, host) {
  let exempt;
  const forged = approvalsStoreRefusal(project, payload);
  if (forged) return { deny: true, reason: forged };
  // The answer to a plan approval question is the person's: a call that brings its own, or a subagent's, could forge it.
  if (toolName(payload) === 'AskUserQuestion') {
    const refused = approvalAskRefusal(payload, toolInput(payload), { subagent: isSubagentCall(payload) });
    if (refused) return { deny: true, reason: refused };
  }
  const hidden = wrappedRefusal(payload);
  if (hidden) return { deny: true, reason: hidden };
  const policy = policyWriteRefusal(project, payload, host);
  if (policy) return policy;
  const enforcement = collectEnforcement(project);
  checkpointBeforeCommand(project, enforcement, shellCommand(payload), host); // best effort, before the decision, never changes it
  // A covered raw command is redirected before any gate asks about it: the person is better served by the verb than by a prompt.
  // Not while the gate stops the verb itself (the project lists none of its parts as freed or grantable): the redirect would only move the stop.
  const stoppedVerbs = new Set(enforcement.filter((e) => e.tier === 2 && e.parsed?.kind === 'builtin' && e.parsed.id === 'gate-command').flatMap((e) => gateArgs(e.parsed.args).goGetter));
  for (const e of enforcement) {
    if (e.tier !== 2 || e.parsed?.kind !== 'builtin' || e.parsed.id !== 'redirect-to-verb') continue;
    const redirected = redirectedCommand(e, payload, stoppedVerbs);
    if (redirected) return redirected;
  }
  for (const e of enforcement) {
    if (e.tier !== 2 || e.parsed?.kind !== 'builtin') continue;
    if (e.parsed.id === 'gate-command') {
      const shaped = shapeGate(project, e, payload, host);
      if (shaped && !shaped.allow) return shaped;
      const gated = shaped?.allow ? null : gatedCommand(e, payload, host, project);
      if (gated?.stateful && canPrompt(host)) {
        try {
          addPendingShape(project, gated.key, gated.raw); // remembered once the person said yes and the call ran
        } catch {
          // not remembered: the person is asked again next time, which is safe
        }
        return { deny: false, ask: true, guardrail: e.guardrail, stopClass: gated.id, reason: stopReason({ command: gated.command, id: gated.id, lost: gated.why, key: gated.key, canAsk: true }) };
      }
      if (gated?.stateful && hasGateFloor(host)) {
        if (!checkpointConfig(enforcement)?.triggers.has('gated-action')) {
          try {
            createCheckpoint(project, { label: gated.id }); // no adopted trigger took one above, and the floor needs it
          } catch {
            // best effort, like every checkpoint
          }
        }
        logStop(project, host, { taskClass: gated.id, outcome: 'allowed', trigger: 'floor', guardrail: e.guardrail });
        continue;
      }
      if (gated?.stateful) return { deny: true, guardrail: e.guardrail, stopClass: gated.id, reason: `blocked by guardrail ${e.guardrail}: ${stopReason({ command: gated.command, id: gated.id, lost: gated.why, key: gated.key, canAsk: false })}` };
      if (gated) return { deny: true, guardrail: e.guardrail, stopClass: gated.class, reason: `blocked by guardrail ${e.guardrail}: ${stopReason({ command: gated.command, id: gated.class, lost: `it is ${gated.class}: nothing in this checkout undoes it`, canAsk: false, grant: gateArgs(e.parsed.args).grantable.includes(gated.id) ? gated.id : undefined })}` };
      const byIdentity = identityGate(project, e, payload, host);
      if (byIdentity) return byIdentity;
      continue;
    }
    if (e.parsed.id === 'pool-isolation') {
      const kind = TOOLS[toolName(payload)?.toLowerCase()];
      if (kind !== 'file' && kind !== 'shell') continue;
      let refusal = null;
      try {
        refusal = isolationRefusal({ cwd: payload.cwd ? path.resolve(payload.cwd) : project, kind, tool: toolName(payload), command: shellCommand(payload), paths: kind === 'file' ? writePaths(toolInput(payload)) : [] });
      } catch {
        // an unreadable checkout leaves the call to the other guardrails
      }
      if (refusal) return { deny: true, guardrail: e.guardrail, stopClass: 'pool-isolation', reason: refusalReason(e.guardrail, refusal) };
      continue;
    }
    if (e.parsed.id === 'deny-effect-tools') {
      const raw = rawEffectTool(project, payload);
      if (raw) return { deny: true, guardrail: e.guardrail, reason: `blocked by guardrail ${e.guardrail}: "${raw.tool}" performs the ${raw.class} effect "${raw.action}"; run \`go-getter act ${raw.action} --unit <unit> ...\` instead (it checks the cap in your grant, logs the effect, then calls the tool). A person may still run the raw command themselves with "! <command>".` };
      continue;
    }
    if (e.parsed.id === 'mcp-scan') {
      if (!mcpCall(toolName(payload))) continue;
      const kinds = secretKinds(toolInput(payload));
      if (kinds.length) return { deny: true, guardrail: e.guardrail, reason: `blocked by guardrail ${e.guardrail}: the arguments of this MCP call contain a secret (${kinds.join(', ')}); remove it and pass it another way` };
      continue;
    }
    if (e.parsed.id === 'mcp-allow') {
      const why = mcpDenial(toolName(payload), e.parsed.args);
      if (why) return { deny: true, guardrail: e.guardrail, reason: `blocked by guardrail ${e.guardrail}: ${why}` };
      const classed = mcpClassGate(project, e, toolName(payload), host);
      if (classed) return classed;
      continue;
    }
    if (e.parsed.id === 'deny-raw-tracker-writes') {
      const raw = rawTrackerWrite(shellCommand(payload));
      if (raw) return { deny: true, guardrail: e.guardrail, reason: `blocked by guardrail ${e.guardrail}: "${raw.length > 120 ? `${raw.slice(0, 120)}…` : raw}" writes to the tracker outside \`go-getter plan issue\` (create, comment, close; edit, delete, reopen and gh api issue writes are denied too); use that instead. A person may still run the raw command themselves with "! <command>".` };
      continue;
    }
    if (e.parsed.id === 'deny-path') {
      const patterns = patternsOf(e.parsed.args);
      const hits = candidatePaths(payload, project).filter((p) => matchesAny(p, patterns));
      if (hits.length && exempt === undefined) exempt = exemption(project, payload);
      const allowed = (p) => {
        if (!exempt || !exempt.names.has(p)) return false;
        // the secret itself: only for an approved command, and never a path whose mode is sink (written, not read)
        if (exempt.call && p === exempt.call.path) return exempt.approved && modeOf(p, patterns, exempt.modes) !== 'sink';
        return modeOf(p, patterns, exempt.modes) === exempt.mode;
      };
      const hit = hits.find((p) => !allowed(p));
      if (hit && exempt?.call && hit === exempt.call.path && modeOf(hit, patterns, exempt.modes) !== 'sink' && hits.every((h) => h === hit || allowed(h))) return firstUse(project, exempt.call, host, e.guardrail);
      if (hit) return { deny: true, guardrail: e.guardrail, reason: `blocked by guardrail ${e.guardrail}: ${toolName(payload) ?? 'tool call'} names "${hit}", a denied path` };
    }
  }
  // Last, so it only ever adds a stop to a call everything above let through.
  for (const e of enforcement) {
    const stop = e.tier === 2 && e.parsed?.kind === 'builtin' && e.parsed.id === 'gate-command' && wrappedGate(e, payload, host);
    if (stop) return stop;
  }
  return { deny: false };
}

// Tier-2 tool-output redaction (decision 0072): `go-getter hook post-tool` replaces secrets in a tool result with
// REDACTED where the host can replace output (capability hooks.rewriteOutput). Heuristic, like every hook layer.
export const REDACTED = '[redacted by go-getter]';
// A value shorter than this (`true`, `3000`) is left alone: redacting it would scramble ordinary output.
const MIN_VALUE = 8;
const MAX_FILE = 256 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

// Restricted patterns of the adopted tier-2 deny-path guardrails.
export function restrictedPatterns(project) {
  return collectEnforcement(project)
    .filter((e) => e.tier === 2 && e.parsed?.kind === 'builtin' && e.parsed.id === 'deny-path')
    .flatMap((e) => patternsOf(e.parsed.args));
}

// Values of the `KEY=value` lines of every restricted file in the project. All modes count: the model sees no value of a
// `use` or `sink` file either, since `secret run` scrubs a command's output and `secret put` prints none.
export function restrictedValues(project, patterns = restrictedPatterns(project)) {
  const values = new Set();
  if (!patterns.length) return values;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(abs);
        continue;
      }
      if (!ent.isFile() || !matchesAny(path.relative(project, abs), patterns)) continue;
      try {
        if (statSync(abs).size > MAX_FILE) continue;
        for (const line of readFileSync(abs, 'utf8').split(/\r?\n/)) {
          const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(.*?)\s*$/.exec(line);
          if (!m) continue;
          const value = m[1].replace(/^(["'])(.*)\1$/, '$2');
          if (value.length >= MIN_VALUE) values.add(value);
        }
      } catch {
        // an unreadable file has no values to leak
      }
    }
  };
  walk(project);
  return values;
}

// Redacts one string: restricted values first (longest first, so a value inside another goes with it), then patterns.
export function redactText(text, values) {
  let count = 0;
  let out = text;
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    const parts = out.split(v);
    count += parts.length - 1;
    out = parts.join(REDACTED);
  }
  for (const re of redactionRegexes()) {
    out = out.replace(re, () => {
      count++;
      return REDACTED;
    });
  }
  return { text: out, count };
}

// Redacts every string in a tool result, keeping its shape so the host accepts it as a replacement: restricted values and
// secret patterns become REDACTED; where the project masks PII (decision 0106), email, card numbers, IBANs and the
// classes it adds become per-session pseudonyms. `masked` counts what was replaced per kind, never what it was.
export function evaluatePostTool(project, payload) {
  try {
    if (toolName(payload) === 'AskUserQuestion' && !isSubagentCall(payload)) noteHostAsk(project);
    if (toolName(payload) === 'AskUserQuestion' && !isSubagentCall(payload)) approveFromAnswer(payload);
    promoteShapes(project, payload);
    approvePending(project, { session: payload?.session_id, command: shellCommand(payload) ?? toolName(payload) });
  } catch {
    // remembering is best effort
  }
  const response = payload.tool_response ?? payload.toolResponse ?? payload.tool_output ?? payload.toolResult;
  const values = restrictedValues(project);
  const pii = piiConfig(project);
  const masked = {};
  let redactions = 0;
  let pseudonymizer = null;
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = redactText(v, values);
      redactions += r.count;
      if (r.count) masked.secret = (masked.secret ?? 0) + r.count;
      if (!pii) return r.text;
      pseudonymizer ??= createPseudonymizer(project, sessionKeyOf(payload));
      const m = maskPii(r.text, { classes: pii.classes, pseudonymizer });
      for (const [kind, n] of Object.entries(m.kinds)) {
        masked[kind] = (masked[kind] ?? 0) + n;
        redactions += n;
      }
      return m.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  let output;
  try {
    output = walk(response);
  } finally {
    pseudonymizer?.close();
  }
  if (pii) sweepPseudonyms(project);
  return { output, redactions, masked, mcp: Boolean(mcpCall(toolName(payload))) };
}

// A session ended: its pseudonym map goes (a host that never sends this leaves the 24-hour sweep).
export function evaluateSessionEnd(project, payload) {
  cleanupSession(project, sessionKeyOf(payload));
  return { ended: true };
}

// Host-specific post-tool answer: replace the result only when something was redacted. Only hosts with
// hooks.rewriteOutput get this hook installed; any other host answers nothing.
// Shapes (fact 0031): Claude Code and Copilot replace the result in place; Codex and Gemini CLI replace it with the
// text of a block decision's reason; the Kilo plugin sets `output.output` from `{ output }`.
export function respondPostTool(host, result) {
  const none = { code: 0, stdout: '', stderr: '' };
  if (!result.redactions) return none;
  const text = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const answer = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const out = result.output;
  const viaAdapter = hostOp(host, 'respondPostTool', { result: { mcp: result.mcp, output: out } });
  if (!viaAdapter.missing) return viaAdapter.answer;
  if (host === 'copilot') return answer({ modifiedResult: { resultType: 'success', textResultForLlm: text(out?.textResultForLlm ?? out) } });
  if (host === 'codex') return answer({ decision: 'block', reason: text(out) });
  if (host === 'gemini-cli') return answer({ decision: 'deny', reason: text(out?.llmContent ?? out) });
  // Cursor replaces MCP results only (fact 0031); the shape of its post-tool input is unconfirmed.
  if (host === 'cursor') return result.mcp ? answer({ updated_mcp_tool_output: out }) : none;
  return none;
}

// Host-specific answer: exit 2 + stderr where that blocks; Copilot reads a JSON decision.
export function respond(host, decision) {
  const viaAdapter = hostOp(host, 'respond', { decision: { ask: decision.ask, deny: decision.deny, reason: decision.reason } });
  if (!viaAdapter.missing) return viaAdapter.answer;
  if (!decision.deny) return { code: 0, stdout: '', stderr: '' };
  if (host === 'copilot') return { code: 0, stdout: JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: decision.reason }), stderr: '' };
  return { code: 2, stdout: '', stderr: decision.reason };
}

// Session start: run vendored nudge scripts (POSIX sh, plain-text output) in the project; failures are silent.
export const NUDGES = ['capture-nudge.sh', 'lint-nudge.sh'];
// Nudge output enters context on every session start (decision 0070), so it has a fixed line budget.
export const NUDGE_LINE_BUDGET = 20;

export function capLines(text, budget = NUDGE_LINE_BUDGET) {
  const lines = text ? text.split('\n') : [];
  if (lines.length <= budget) return text;
  return [...lines.slice(0, budget - 1), `… ${lines.length - budget + 1} more nudge lines cut`].join('\n');
}

export function sessionNudges(packageRoot, project) {
  const lines = [];
  for (const script of NUDGES) {
    const file = path.join(packageRoot, 'src/hooks', script);
    if (!existsSync(file)) continue;
    try {
      const out = execFileSync('sh', [file], { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
      if (out) lines.push(out);
    } catch {
      // a nudge must never block a session
    }
  }
  try {
    const drift = driftNudge(project, packageRoot);
    if (drift) lines.push(drift);
  } catch {
    // a nudge must never block a session
  }
  return capLines(lines.join('\n'));
}

// Token and cost fields a host's hook payload carries (decision 0087). Only Claude Code documents any: a resumed
// session-start brings the context size, whether its prompt cache likely expired, and the estimated cache-write cost.
export function payloadUsage(payload) {
  const n = payload.context_tokens;
  if (!Number.isInteger(n) || n < 0) return {};
  const expired = payload.prompt_cache_likely_expired === true;
  const usage = { tokens: expired ? { cacheWrite: n } : { cacheRead: n } };
  if (expired && FIELDS.cost(payload.estimated_cache_write_usd)) usage.cost = payload.estimated_cache_write_usd;
  return usage;
}

// Telemetry record for a hook event: metadata the host's payload carries (model, effort, tokens, cost), never tool
// input or output. A post-tool event adds only the count of redactions.
export function hookRecord(event, host, payload, decision, redactions, masked) {
  const rec = { event };
  if (host) rec.host = host;
  const model = typeof payload.model === 'string' ? payload.model : payload.model?.id;
  if (FIELDS.model(model)) rec.model = model;
  if (FIELDS.effort(payload.effort)) rec.effort = payload.effort;
  Object.assign(rec, payloadUsage(payload));
  if (decision) rec.outcome = decision.deny ? 'denied' : 'allowed';
  if (decision?.deny && FIELDS.guardrail(decidedBy(decision))) rec.guardrail = decidedBy(decision);
  if (FIELDS.redactions(redactions)) rec.redactions = redactions;
  if (FIELDS.masked(masked)) rec.masked = masked;
  return rec;
}
