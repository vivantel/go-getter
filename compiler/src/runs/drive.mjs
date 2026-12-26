// `plan drive [plan]`: a PROTOTYPE of the run loop as a script. `run-plan` has a model session do the loop (read the next step, start
// agents, commit, run the Check, mark the step, start the reviewer); in a trial that session used about 70% of a run's tokens. Here
// the loop is code and a model is called only for the work: one headless worker per group of a wave, one reviewer per review step,
// one more worker when a handoff is BLOCKED, a Check is red or a review has an important finding. Anything else stops the drive
// with exit 1 and the reason: there is no judgment between steps, by design.
//
// It calls this package's own commands (plan run, wave, brief, finish-step, review-packet, stop), so each rule stays in one place.
// How a session is started and read is the host's (hosts/<host>.mjs: agentFile, headlessSession, sessionEvent); nothing here names a
// host. A host that writes no result line gets its result added up from its events. A host without those operations cannot be driven, and the drive says so.
// After each wave the work is pushed and the pull request opened with `go-getter pr`, which holds until the project's `delivery` unit is
// complete; a drive never merges.
// Where the project uses the worktree pool, each worker works in a slot of its own and its commits are picked into this checkout; else the
// workers share this checkout.
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readPlan, stemOf } from '../plan.mjs';
import { cleanGitEnv, defaultBranch } from '../git-env.mjs';
import { REVIEW_FORMAT } from './brief-format.mjs';
import { runParams } from './params.mjs';
import { poolConfig } from '../pool/config.mjs';
import { mainCheckout } from '../pool/state.mjs';
import { hostOp, headlessHosts } from '../hosts/registry.mjs';
import { activeRun } from './record.mjs';
import { spentUsd } from './next.mjs';
import { checkDir } from './finish.mjs';
import { approvalRefusal, stepHashes } from '../plan-approval.mjs';
import { scopesOverlap } from '../work/scope.mjs';
import { DATA_CLASSES } from '../routing/eligibility.mjs';

const REVIEW_ASK = 'Ask, with file:line: does it do what the spec says and nothing else; siblings left; conflicts with decisions and guardrails; empty, resume and reconnect cases; tests that pass with the change removed.';
const LEFT_TO_DRIVER = 'Do not commit and do not mark the step: the driver of this run commits your files and runs the Check.';
const NO_COMMIT = `${LEFT_TO_DRIVER} Other workers write other paths of this checkout at the same time; leave their files alone.`;
const OWN_TREE = `${LEFT_TO_DRIVER} You work in a worktree of your own.`;
// A worker's brief stops at a decision only the owner can take. One that can be undone is no such stop here: the worker says what it took.
const CHOICE_ASK = 'A choice that can be undone later by changing files is no reason to stop: take the option you recommend, go on, and add one line per such choice to your reply: `choice: <the question> | recommended: <the option you took>`. An irreversible or outward action is still a stop.';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The paths a checkout holds as changed, new, deleted or renamed (both names), from its root; go-getter's own state left out.
function changedFiles(dir) {
  const parts = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: dir, env: cleanGitEnv(process.env), encoding: 'utf8' }).split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (!parts[i]) continue;
    files.push(parts[i].slice(3));
    if (/[RC]/.test(parts[i].slice(0, 2))) files.push(parts[++i]);
  }
  return files.filter((f) => !f.startsWith('.go-getter/'));
}
// Whether a step's Own entries (paths, directories or globs) cover a file.
const covers = (own, file) => own.some((o) => o === file || scopesOverlap([o], [file]));
const literal = (files) => files.map((f) => `:(literal)${f}`);
// Stage these files of `dir`, deletions included; one that is already gone from disk and index has its removal staged.
function stage(dir, files) {
  const there = files.filter((f) => existsSync(path.join(dir, f)) || git(dir, 'ls-files', '--', `:(literal)${f}`));
  if (there.length) git(dir, 'add', '-A', '--', ...literal(there));
}

// A session of an agent host: what such a host sets in the environment of the commands it runs.
const AGENT_ENV = ['CLAUDECODE', 'OPENCODE', 'CURSOR_AGENT', 'GEMINI_CLI', 'CODEX_SANDBOX'];
export const inAgentSession = (env = process.env) => AGENT_ENV.some((k) => env[k]);
// The host arguments an agent session may pass on: each takes a value and none widens what a session may do. Anything else is a person's.
const NARROW_ARGS = new Set(['--model', '--effort', '--variant', '--max-turns', '--max-budget-usd']);
export function wideningArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const [flag, value] = args[i].split(/=(.*)/s);
    if (!NARROW_ARGS.has(flag)) return args[i];
    if (value === undefined) i += 1;
  }
  return null;
}

// A session runs this long at most (a heavy step four times as long), a keep-warm one this long.
const SESSION_MS = Number(process.env.GO_GETTER_DRIVE_SESSION_MS) || 30 * 60 * 1000;
const PING_LIMIT_MS = 2 * 60 * 1000;
const CHECK_MS = 10 * 60 * 1000;
const WATCH_MS = Number(process.env.GO_GETTER_DRIVE_WATCH_MS) || 5000;

// One child process to its end: { code, stdout, stderr }. Never throws; a command that cannot start has code 127.
function exec(cmd, args, { cwd, env = process.env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: `${stderr}${e.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

// One headless session, read as it streams: `onFirst(usage)` fires at its first reply (the moment its prompt prefix is in the cache,
// so siblings that share the prefix may start). The session's result is the last line that holds one; for a host that writes no such
// line, it is the last message's text with the usage of every step added up. `stdin` is written to the session, when the host has one.
// Detached children do not get the terminal's signals, so one handler passes them on to every session that runs.
const running = new Set();
const forward = (signal) => { for (const kill of running) kill(signal); process.exit(130); };
function onSignals(kill) {
  if (!running.size) for (const s of ['SIGINT', 'SIGTERM']) process.on(s, forward);
  running.add(kill);
  return () => {
    running.delete(kill);
    if (!running.size) for (const s of ['SIGINT', 'SIGTERM']) process.removeListener(s, forward);
  };
}

// `timeoutMs` and `abort()` (the reason to end now, or null) end a session: its whole process group is killed.
function streamSession(cmd, args, { cwd, onFirst, env = process.env, read, stdin, timeoutMs, abort }) {
  return new Promise((resolve) => {
    let buffer = '';
    let stderr = '';
    let result = null;
    let first = false;
    let error = null;
    let text = '';
    let message = null;
    let usage = null;
    const fire = (at) => { if (!first) { first = true; onFirst?.(at ?? null); } };
    const take = (line) => {
      const event = read(line);
      if (event.first) fire(event.first);
      if (event.result) result = event.result;
      if (event.error) error = event.error;
      if (event.usage) usage = { tokens: (usage?.tokens ?? 0) + event.usage.tokens, usd: (usage?.usd ?? 0) + event.usage.usd };
      if (event.text !== undefined) { text = event.message === message ? text + event.text : event.text; message = event.message; }
    };
    const child = spawn(cmd, args, { cwd, env, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true });
    const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
    let ended = null;
    let hard = null;
    const end1 = (why) => { if (ended) return; ended = why; kill('SIGTERM'); hard = setTimeout(() => kill('SIGKILL'), 2000); };
    const started = Date.now();
    const watch = setInterval(() => {
      const why = Date.now() - started >= timeoutMs ? `the session ran past its limit of ${Math.round(timeoutMs / 1000)} s and was ended` : abort?.();
      if (why) end1(why);
    }, Math.min(WATCH_MS, Math.max(50, timeoutMs / 4)));
    const forget = onSignals(kill);
    // A session that ends before it has read its prompt closes the pipe: its exit code says what happened.
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
    child.stdout.on('data', (d) => {
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(take);
    });
    child.stderr.on('data', (d) => { stderr += d; });
    const end = (code) => {
      clearInterval(watch);
      clearTimeout(hard);
      forget();
      take(buffer);
      fire(null);
      if (ended) { result = null; error = ended; code = code || 1; }
      resolve({ code, result: result ?? (usage && !error ? { text, ...usage } : null), stderr, error, usage });
    };
    child.on('error', (e) => { error = e.message; end(127); });
    child.on('close', (code) => end(code ?? 1));
  });
}

// The files a brief names that the driver can hand over in the prompt: they exist, are inside the project, are not what the step
// writes and are not the plan. A worker otherwise fetches each with a tool call of its own, into a cache no sibling can read.
const MAX_FILE_CHARS = 60_000;
export function namedFiles(project, tail, { own = [], skip = [] } = {}) {
  const found = new Set();
  for (const m of String(tail ?? '').matchAll(/[\w@.\/-]+\.[A-Za-z0-9]+/g)) {
    const p = m[0].replace(/^\.\//, '').replace(/[.,;:]+$/, '');
    if (p.startsWith('/') || p.includes('..') || skip.includes(p) || own.some((o) => p === o || p.startsWith(o.endsWith('/') ? o : `${o}/`))) continue;
    const abs = path.join(project, p);
    try { if (statSync(abs).isFile() && statSync(abs).size <= MAX_FILE_CHARS) found.add(p); } catch { /* not a file of the project */ }
  }
  return [...found].sort();
}
const GIVEN = 'The driver of this run read these files for you just now. They are current: do not read them again.';
export const fileBlock = (project, files) => (files.length ? `${GIVEN}\n\n${files.map((f) => `===== ${f} =====\n${readFileSync(path.join(project, f), 'utf8').trimEnd()}`).join('\n\n')}` : '');
// Where a host has a short and a long prompt-cache lifetime, the long one costs more to write. A worker that makes a request every
// few seconds for a minute never reads anything older than that, so it asks for the short one; a step the plan marks as heavy (a
// `Limits:` that is not `none`) may sit in one command for longer, and keeps the host's default (on some accounts also the short one:
// see the host adapter).
export const isHeavy = (tail) => { const limits = /^Limits:\s*(.+)$/m.exec(String(tail ?? ''))?.[1]?.trim(); return Boolean(limits) && !/^none\b/i.test(limits); };
// While a wave with a shared layer runs, a session that only reads that layer is sent this often, so that the next wave still finds it.
const PING_MS = Number(process.env.GO_GETTER_DRIVE_PING_MS) || 4 * 60 * 1000;

// Below this size a shared layer is not worth a sibling's wait for the first worker's reply.
const WARM_MIN_CHARS = 8000;

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const firstLine = (s) => String(s ?? '').trim().split('\n')[0];

// The result word of a worker's handoff, and the verdict word and important findings of a reviewer's reply.
// Where a reply holds several result lines (a quoted brief, an earlier attempt), the least finished one counts.
export const handoffResult = (text) => {
  const found = [...String(text ?? '').matchAll(/^[\s>#*_`-]*result[*_`]*\s*:[*_`\s]*(DONE|PARTIAL|BLOCKED)\b/gmi)].map((m) => m[1].toUpperCase());
  return ['BLOCKED', 'PARTIAL', 'DONE'].find((w) => found.includes(w)) ?? null;
};
// An empty reply has no verdict (null); any other reply without a verdict word counts as NOTES (delegation.md, Review).
const VERDICT = /^\W*(?:(?:Verdict|VERDICT|verdict)\W+)?(PASS|NOTES|BLOCK)\b[*_`]*/;
export const reviewVerdict = (text) => {
  const lines = String(text ?? '').split('\n');
  const line = lines.find((l) => VERDICT.test(l));
  return line ? VERDICT.exec(line)[1] : lines.some((l) => l.trim()) ? 'NOTES' : null;
};
// A reply as the verdict file holds it: from its verdict line on, since a plan's Check reads the first line; NOTES when it has none.
export function verdictFirst(text) {
  const lines = String(text ?? '').trim().split('\n');
  const at = lines.findIndex((l) => VERDICT.test(l));
  return at < 0 ? `NOTES\n${lines.join('\n')}` : [lines[at].replace(VERDICT, '$1'), ...lines.slice(at + 1)].join('\n');
}
export const choicesOf = (text) => [...String(text ?? '').replace(/[`*]+/g, (m, at, all) => (/(^|\n)[\s-]*$/.test(all.slice(0, at)) && all[at + m.length] === ' ' ? m : '')).matchAll(/^\s*(?:[-*]\s+)?choice:\s*([^|\n]+?)\s*\|\s*recommended:\s*(.+?)\s*$/gim)].map(([, question, recommendation]) => ({ question, recommendation }));
export const importantFindings = (text) => String(text ?? '').split('\n').filter((l) => /,\s*important\s*,/i.test(l));

// The review packet as text, so that the reviewer starts with it and makes no call to fetch it; a file too large to hand over is named.
const MAX_PACKET_CHARS = 300_000;
function packetBlock(out) {
  const parts = [];
  for (const name of ['spec.md', 'diff.patch', 'rules.md']) {
    const p = path.join(out, name);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf8');
    parts.push(text.length <= MAX_PACKET_CHARS ? `===== ${name} =====\n${text.trimEnd()}` : `===== ${name} =====\n(too large to hand over: read ${p})`);
  }
  return parts.length ? `${parts.join('\n\n')}\n\n=====\n\n` : '';
}

export async function drive({ project, file, cliPath, host, bin = null, hostArgs = [], maxConcurrent = 3, log = (line) => console.error(line) }) {
  const rel = path.relative(project, file).split(path.sep).join('/');
  const stem = stemOf(file);
  const cli = (...args) => exec(process.execPath, [cliPath, ...args], { cwd: project });
  const sessions = [];
  const done = [];
  const stop = async (reason) => {
    log(`drive: stopped: ${reason}`);
    return { ok: false, reason, done, sessions };
  };
  if (!headlessHosts().includes(host)) return stop(`host ${host ?? '(none detected)'} has no headless session that a script can start; hosts that have one: ${headlessHosts().join(', ') || 'none'}`);
  const refused = hostOp(host, 'headlessSession', { role: 'implementer', prompt: '', env: { ...process.env } }).refused;
  if (refused) return stop(refused);
  const roleDefined = (role, cwd = project) => existsSync(path.join(cwd, hostOp(host, 'agentFile', { role }).file));
  const slots = runParams(project)['slot-tool'] === 'pool' && poolConfig(mainCheckout(project)).enabled;

  // A step is never committed on the default branch (finish-step refuses there), so the drive leaves it before anything else.
  const branch = git(project, 'branch', '--show-current');
  const base = defaultBranch(project);
  if (branch && (base.known ? branch === base.name : ['main', 'master'].includes(branch))) {
    const work = `run/${stem}`;
    try { git(project, 'switch', '-c', work); } catch { git(project, 'switch', work); }
    log(`drive: on the default branch (${branch}); working on ${work}`);
  }
  // Refused before anything is touched: from an agent session the plan needs a person's approval and no host argument widens.
  if (inAgentSession()) {
    const widening = wideningArg(hostArgs);
    if (widening) return stop(`--host-arg ${widening} is not passed on from an agent session; a person runs the drive with it`);
    let why;
    try { why = approvalRefusal(file); } catch { why = 'the plan cannot be read'; }
    if (why) return stop(`an agent session drives an approved plan only: ${why}`);
  }
  const startSha = git(project, 'rev-parse', 'HEAD');
  // What the user had uncommitted or staged: no commit of the drive holds it, and nothing resets or stashes it.
  const contentOf = (f) => { try { return createHash('sha256').update(readFileSync(path.join(project, f))).digest('hex'); } catch { return null; } };
  const dirtyBefore = new Map(changedFiles(project).map((f) => [f, contentOf(f)]));
  const touched = () => [...dirtyBefore].filter(([f, was]) => f !== rel && contentOf(f) !== was).map(([f]) => f);
  // What a Check left in the checkout while no worker ran: its output, not a worker's file.
  const made = new Set();
  let working = 0;
  let workersStarted = 0;

  const opened = await cli('plan', 'run', rel, '--json');
  const first = parse(opened.stdout);
  if (first?.stop) return stop(`${first.stop.code} (${first.stop.class}): ${first.stop.reason}`);
  if (opened.code !== 0 && !first) return stop(firstLine(opened.stderr) || `plan run exited ${opened.code}`);

  // The steps as they were asked for when the drive began: a Check or any other field that a session changes is never run.
  const asked0 = stepHashes(readFileSync(file, 'utf8'));
  // Why nothing more is started: the run ended (`plan stop`, its hours), its spend cap, or the plan changed.
  let halted = null;
  const hasRun = Boolean(activeRun(project));
  if (!hasRun && readPlan(file).steps.some((s) => !['done', 'moved'].includes(s.state))) return stop('no run is active after plan run');
  const over = () => {
    if (halted || !hasRun) return halted;
    const run = activeRun(project);
    if (!run) return (halted = 'the run has ended (plan stop, or its hours)');
    const spent = Math.max(spentUsd(project, run), sessions.reduce((n, s) => n + s.usd, 0));
    if (run.spendCapUsd && spent >= run.spendCapUsd) return (halted = `spend $${spent.toFixed(2)} has reached the cap of $${run.spendCapUsd}`);
    return null;
  };
  const planChanged = () => {
    const now = stepHashes(readFileSync(file, 'utf8'));
    const ids = [...new Set([...Object.keys(asked0), ...Object.keys(now)])].filter((id) => asked0[id] !== now[id]);
    if (ids.length) halted = `step ${ids.join(', ')} of ${rel} changed during the drive; its Check is not run. See git diff -- ${rel}, restore it, then drive again`;
    return ids.length ? halted : null;
  };

  // Why the last session that did not finish failed, as far as it said.
  let failure = '';
  const whyNot = () => (failure ? `: ${failure}` : '');

  // One headless session; its text reply, or null when it did not run to an end.
  // `route` is the router's answer for the session ({} where routing names none); with `data` it decides the model over every other choice.
  const session = async ({ role, label, prompt, readOnly = false, addDir, shared = '', onFirst, longLived = false, expectHit = false, quiet = false, cwd = project, route = {}, data = null }) => {
    if (over()) { failure = halted; onFirst?.(); return null; }
    // Which of `--model` and an agent definition's model wins is not documented, so a Data session takes no agent definition.
    const call = hostOp(host, 'headlessSession', { role, roleDefined: !data && roleDefined(role, cwd), prompt, shared, readOnly, addDir, separateDirs: slots, shortCache: !longLived, extraArgs: hostArgs, route, forceModel: Boolean(data), env: { ...process.env } });
    const started = Date.now();
    let firstRead = null;
    let firstAfter = null;
    if (!quiet) { working += 1; workersStarted += 1; }
    const r = await streamSession(bin ?? call.command, call.args, { cwd, stdin: call.stdin, env: { ...process.env, PWD: cwd, ...call.env }, read: (line) => hostOp(host, 'sessionEvent', { line }),
      timeoutMs: quiet ? Math.min(PING_LIMIT_MS, SESSION_MS) : SESSION_MS * (longLived ? 4 : 1), abort: over,
      onFirst: (at) => { firstRead = at?.cacheRead ?? null; firstAfter = Math.round((Date.now() - started) / 100) / 10; onFirst?.(); } });
    if (!quiet) working -= 1;
    const spent = r.result ?? r.usage;
    const usage = { tokens: spent?.tokens ?? 0, usd: spent?.usd ?? 0 };
    // A worker that started after a sibling's first reply and read nothing from the cache lost the shared layer: said, never assumed.
    const missed = expectHit && call.sharedCached && firstRead === 0;
    sessions.push({ role, label, seconds: Math.round((Date.now() - started) / 1000), exit: r.code, firstRead, firstAfter, missed, ping: quiet, ...usage });
    if (!quiet) log(`drive: ${role} ${label}: exit ${r.code}, ${usage.tokens} tokens, $${usage.usd.toFixed(2)}${missed ? '; it MISSED the shared layer in the cache' : ''}`);
    if (r.code === 0 && r.result) return r.result.text;
    failure = firstLine(r.error ?? r.stderr);
    return null;
  };

  // The router's answer for a session on this host, as `go-getter route` gives it (delegation.md, Data steps): the route, {} where
  // routing names no model, or { human } where the step goes to a person.
  const routeFor = async (taskClass, data = null, { capabilities = [], depth = null } = {}) => {
    const r = await cli('route', '--class', taskClass, '--host', host, ...(data ? ['--data-class', data] : []), ...(capabilities.length ? ['--capabilities', capabilities.join(',')] : []), ...(depth ? ['--depth', depth] : []));
    const answer = parse(r.stdout);
    if (!answer) {
      if (!data && /not adopted/.test(r.stderr)) return {};
      return { human: `no model can be routed for a ${data ? `Data: ${data} ` : ''}step: ${firstLine(r.stderr) || `route exited ${r.code}`}` };
    }
    if (answer.action === 'human') return { human: answer.reason };
    if (data && !answer.delegateModel) return { human: `this host accepts no model that may read Data: ${data}` };
    return answer;
  };
  // The highest `Data:` on a branch counts for the whole branch: of the steps that are done and those being worked.
  const branchData = (ids = []) => readPlan(file).steps.filter((s) => s.data && (s.state === 'done' || ids.includes(s.id)))
    .reduce((top, s) => (DATA_CLASSES.indexOf(s.data) > DATA_CLASSES.indexOf(top) ? s.data : top), null);

  const briefOf = async (id) => parse((await cli('plan', 'brief', id, rel, '--json')).stdout);
  const ownOf = (tail) => (/^Own:\s*(.+)$/m.exec(tail ?? '')?.[1] ?? '').split(/\s*,\s*/).map((p) => p.trim()).filter((p) => p && p !== 'none');
  const stepOf = (id) => readPlan(file).steps.find((s) => s.id === id);

  // Workers of a wave end at different times in one checkout; what follows a worker (git add, commit, finish-step) runs for one step
  // at a time, or two of them meet in git's index and in the plan file.
  let queue = Promise.resolve();
  const oneAtATime = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };

  // Commit what a step's worker wrote under its Own paths, then let finish-step run the Check and do the bookkeeping. A commit
  // whose Check is red is taken back, so that no delivery pushes it as passed; its files stay for the next worker.
  // A worker in a slot: the commit is made there and picked into this checkout, where the Check runs.
  // Commit these files of `dir` and nothing else that is staged there. False when they hold no change.
  const commitOnly = (dir, files, subject) => {
    stage(dir, files);
    const staged = git(dir, 'diff', '--cached', '--name-only', '--no-renames', '--', ...literal(files)).split('\n').filter(Boolean);
    if (staged.length) git(dir, 'commit', '-q', '-m', subject, '--', ...literal(staged));
    return staged.length > 0;
  };
  // Take back the drive's commits since `before`, leaving every other index entry as it is. `restore` also takes their files out of
  // the working tree (a slot keeps its own copy of them).
  const undo = (before, restore) => {
    if (git(project, 'rev-parse', 'HEAD') === before) return;
    const files = git(project, 'diff', '--name-only', '--no-renames', before, 'HEAD').split('\n').filter(Boolean);
    git(project, 'reset', '-q', '--soft', before);
    if (!files.length) return; // a reset with no path would unstage everything the user had staged
    git(project, 'reset', '-q', before, '--', ...literal(files));
    if (!restore) return;
    for (const f of files) {
      if (git(project, 'ls-files', '--', `:(literal)${f}`)) git(project, 'checkout', '-q', '--', `:(literal)${f}`);
      else rmSync(path.join(project, f), { force: true });
    }
  };
  const finish = (id, own, subject, slot, ctx) => oneAtATime(() => finishNow(id, own, subject, slot, ctx));
  const finishNow = async (id, own, subject, slot, { groupOwn, beside = [] }) => {
    const at = slot?.path ?? project;
    if (halted) return { ok: false, why: halted };
    let before = null;
    let tip = null;
    const takeBack = () => { if (before && stepOf(id)?.marker !== 'x') undo(before, Boolean(slot)); };
    try {
      const changed = changedFiles(at).filter((f) => !(slot ? slot.baseline.has(f) : dirtyBefore.has(f)));
      // A file outside every Own path would be left out of the commit while the step is marked done.
      if (slot) {
        const committed = git(at, 'diff', '--name-only', '--no-renames', slot.from, 'HEAD').split('\n').filter(Boolean);
        const outside = [...new Set([...changed, ...committed])].filter((f) => !covers(groupOwn, f));
        if (outside.length) return { ok: false, why: `the worker changed files outside Own (${groupOwn.join(', ')}), which would not reach this checkout: ${outside.slice(0, 10).join(', ')}` };
      } else {
        const mixed = touched();
        if (mixed.length) return { ok: false, why: `the worker changed ${mixed.join(', ')}, which you had uncommitted: the two cannot be told apart, so nothing of the step is committed` };
        const outside = changed.filter((f) => f !== rel && !made.has(f) && !covers([...groupOwn, ...beside], f));
        if (outside.length) return { ok: false, why: `the checkout has files outside Own (${groupOwn.join(', ')}), which no commit would hold: ${outside.slice(0, 10).join(', ')}` };
      }
      const mine = changed.filter((f) => covers(own, f));
      before = git(project, 'rev-parse', 'HEAD');
      if (mine.length) commitOnly(at, mine, subject);
      const commits = slot ? git(at, 'rev-list', '--reverse', `${slot.from}..HEAD`) : '';
      if (commits) {
        try { git(project, 'cherry-pick', ...commits.split('\n')); } catch (e) { git(project, 'cherry-pick', '--abort'); throw e; }
        tip = git(at, 'rev-parse', 'HEAD');
      }
    } catch (e) {
      return { ok: false, why: firstLine(e.stderr ?? e.message) };
    }
    if (planChanged()) { takeBack(); return { ok: false, why: halted }; }
    const quietSince = working ? null : workersStarted;
    const had = new Set(changedFiles(project));
    const f = await cli('plan', 'finish-step', id, rel, '--no-push', ...(beside.length ? ['--beside', beside.join(',')] : []));
    if (quietSince === workersStarted && !working) for (const x of changedFiles(project)) if (!had.has(x)) made.add(x);
    if (f.code !== 0) {
      takeBack();
      return { ok: false, why: `${firstLine(f.stderr)}\n${f.stdout.trim().split('\n').slice(-20).join('\n')}` };
    }
    if (tip) slot.from = tip;
    return { ok: true };
  };
  // What a parked step left in the shared checkout is put aside, so that it blocks no other step and is pushed with none.
  const putAside = (label, own) => oneAtATime(() => {
    const files = changedFiles(project).filter((f) => !dirtyBefore.has(f) && covers(own, f));
    if (!files.length) return null;
    const name = `drive ${stem}: ${label}, not passed`;
    try { git(project, 'stash', 'push', '-q', '-u', '-m', name, '--', ...literal(files)); } catch (e) { log(`drive: ${label}: its files stay uncommitted: ${firstLine(e.stderr ?? e.message)}`); return null; }
    return name;
  });

  // A slot of the pool at this checkout's HEAD, detached: no branch is made, and `from` is the last commit this checkout already has.
  const takeSlot = async (group) => {
    const got = await cli('pool', 'acquire', '--session', `drive-${stem}-${group.steps.join('-')}-${process.pid}`, '--json');
    const slot = got.code === 0 ? parse(got.stdout) : null;
    if (!slot) return { why: firstLine(got.stderr) || `pool acquire exited ${got.code}` };
    slot.from = await oneAtATime(() => git(project, 'rev-parse', 'HEAD'));
    git(slot.path, 'checkout', '-q', '--detach', slot.from);
    slot.baseline = new Set(changedFiles(slot.path));
    return slot;
  };
  // Freed only when nothing would be lost; else it stays claimed and its path is returned.
  const freeSlot = async (slot) => {
    if (!git(slot.path, 'status', '--porcelain') && git(slot.path, 'rev-parse', 'HEAD') === slot.from) {
      git(slot.path, 'checkout', '-q', '--detach', slot.base);
      if ((await cli('pool', 'release', slot.slot, '--expect', '-')).code === 0) return null;
    }
    return slot.path;
  };

  // A group of work steps: one worker for the group; one more, with what went wrong, when it is BLOCKED or its Check is red.
  const work = async (group, { shared = '', sharedFiles = [], gate = null, onFirst, expectHit = false, beside = [] } = {}) => {
    const briefs = group.briefs;
    if (group.route.human) return `step ${group.steps.join(', ')}: ${group.route.human}`;
    if (briefs.some((b) => !b.tail)) return `no brief for step ${group.steps.join(', ')}`;
    const own = briefs.flatMap((b) => ownOf(b.tail));
    const mine = fileBlock(project, [...new Set(briefs.flatMap((b) => namedFiles(project, b.tail, { own, skip: [rel, ...sharedFiles] })))]);
    if (gate) await gate;
    if (!slots) {
      const failed = await attempts(group, { mine, shared, onFirst, expectHit, beside });
      const aside = failed ? await putAside(`step ${group.steps.join(', ')}`, own) : null;
      return aside ? `${failed} (its files are in git stash: ${aside})` : failed;
    }
    const slot = await takeSlot(group);
    if (slot.why) return `step ${group.steps.join(', ')}: no worktree slot: ${slot.why}`;
    let trouble = null;
    let kept = null;
    try {
      trouble = await attempts(group, { mine, shared, onFirst, expectHit, slot });
    } finally {
      kept = await freeSlot(slot);
    }
    if (kept) log(`drive: step ${group.steps.join(', ')}: ${slot.slot} keeps files that are nowhere else: ${kept}`);
    return trouble && kept ? `${trouble} (its files are in ${kept})` : trouble;
  };

  const attempts = async (group, { mine, shared, onFirst, expectHit, slot = null, beside = [] }) => {
    const { briefs } = group;
    const role = group.executor ?? 'implementer';
    const hasRole = !group.data && roleDefined(role, slot?.path);
    const groupOwn = briefs.flatMap((b) => ownOf(b.tail));
    const body = `${mine ? `${mine}\n\n=====\n\n` : ''}${hasRole ? '' : `${briefs[0].head}\n\n`}${briefs.map((b) => b.tail).join('\n\n')}\n\n${slot ? OWN_TREE : NO_COMMIT}\n${CHOICE_ASK}`;
    let trouble = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await session({ role, cwd: slot?.path, shared, onFirst, route: group.route, data: group.data, expectHit: expectHit || attempt > 0, longLived: briefs.some((b) => isHeavy(b.tail)), label: `step ${group.steps.join(', ')}${attempt ? ' (second worker)' : ''}`, prompt: trouble ? `${body}\n\nPrevious handoff or failure, from a worker before you; its files are in the checkout:\n${trouble}` : body });
      if (reply === null) { trouble = `the worker session did not finish${whyNot()}`; if (halted) break; continue; }
      // Kept in the owner queue as a `default` item: the run goes on, and the person can reverse it afterwards.
      for (const c of choicesOf(reply)) {
        const added = await cli('plan', 'queue', 'add', '--class', 'default', '--step', briefs[0].id, '--question', c.question, '--recommend', c.recommendation, '--proceeds', 'done as recommended');
        if (added.code === 0) continue;
        log(`drive: the choice "${c.question}" is not in the owner queue: ${firstLine(added.stderr) || `queue add exited ${added.code}`}`);
        unqueued.push({ step: briefs[0].id, ...c });
      }
      // Only DONE goes on: PARTIAL and a reply with no result line are not a finished step, whatever its Check says.
      const result = handoffResult(reply);
      if (result !== 'DONE') { trouble = result ? reply : `the worker's reply has no result line\n${reply}`; continue; }
      trouble = null;
      for (const b of briefs) {
        const step = stepOf(b.id);
        const f = await finish(b.id, ownOf(b.tail), `feat(${stem}): step ${b.id} ${step?.title ?? ''}`.trim(), slot, { groupOwn, beside });
        if (!f.ok) { trouble = `finish-step ${b.id} failed: ${f.why}`; break; }
        if (!done.includes(b.id)) done.push(b.id);
      }
      if (!trouble) return null;
      if (halted) break;
    }
    return `step ${group.steps.join(', ')}: ${firstLine(trouble)}`;
  };

  // The branch's commits of this plan's steps since it left the default branch, oldest first: what an earlier drive did is there.
  const planCommits = () => {
    let from = null;
    for (const ref of [`origin/${base.name}`, base.name]) {
      try { from = git(project, 'merge-base', 'HEAD', ref); break; } catch { /* no such ref */ }
    }
    if (!from) return [];
    const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ours = new RegExp(`^(?:(?:feat|fix)\\(${esc}\\): |docs\\(plans\\): step \\S+ of ${esc} done)`);
    return git(project, 'log', '--reverse', '--format=%H%x09%s', `${from}..HEAD`).split('\n').map((l) => l.split('\t')).filter(([, subject]) => ours.test(subject ?? ''))
      .map(([sha, subject]) => ({ sha, step: /(?:: step |: step )(\S+)/.exec(subject)?.[1] ?? null }));
  };
  // Run the Checks of these steps again; the first red one, or null.
  const redCheck = async (ids) => {
    for (const id of ids) {
      const step = stepOf(id);
      if (!step?.check) continue;
      let dir;
      try { dir = checkDir(project, step.fields?.Repo?.trim()); } catch { return id; }
      const r = await new Promise((resolve) => {
        const child = spawn(step.check, { cwd: dir, shell: true, stdio: 'ignore', timeout: CHECK_MS });
        child.on('error', () => resolve(127));
        child.on('close', (code) => resolve(code ?? 1));
      });
      if (r !== 0) return id;
    }
    return null;
  };

  // A review step: a fresh read-only reviewer on the packet of the steps done so far, by this drive or an earlier one; an important
  // finding gets one fixing worker, the reviewed steps' Checks again, and a second reviewer on the change since. A second BLOCK
  // stops the drive.
  const review = async (group) => {
    const id = group.steps[0];
    const brief = await briefOf(id);
    const target = ownOf(brief?.tail)[0] ?? `docs/reviews/${stem}-${id}.md`;
    const all = readPlan(file).steps;
    const needed = new Set();
    const need = (x) => { for (const n of all.find((s) => s.id === x)?.needs ?? []) { const m = String(n).replace(/^.*#/, ''); if (!needed.has(m)) { needed.add(m); need(m); } } };
    need(id);
    const commits = planCommits();
    const committed = new Set(commits.map((c) => c.step).filter(Boolean));
    const reviewed = all.filter((s) => s.state === 'done' && s.class !== 'review' && !group.steps.includes(s.id) && (done.includes(s.id) || needed.has(s.id) || committed.has(s.id))).map((s) => s.id);
    if (!reviewed.length) return `review step ${id}: no step is done, so there is nothing to review`;
    // From before the first commit of the plan's work on this branch, else from where this drive began.
    const from = commits.length ? `${commits[0].sha}^` : startSha;
    const data = branchData(reviewed);
    const rounds = [];
    let since = null;
    let findingsFile = null;
    for (let round = 0; round < 2; round += 1) {
      const out = mkdtempSync(path.join(tmpdir(), 'gg-drive-review-'));
      const packet = await cli('plan', 'review-packet', reviewed.join(','), rel, '--out', out, ...(since ? ['--since', since, '--findings', findingsFile] : ['--base', from]), '--json');
      if (packet.code !== 0) return `review step ${id}: ${firstLine(packet.stderr)}`;
      const route = await routeFor('review', data, { depth: parse(packet.stdout)?.depth ?? 'standard' });
      if (route.human) return `review step ${id}: ${route.human}`;
      const reply = await session({ role: 'reviewer', label: `step ${id}${round ? ' (second round)' : ''}`, readOnly: true, addDir: out, route, data,
        prompt: `${packetBlock(out)}Review a change: its spec, its diff and the rules that can apply are above, from ${out}; read the files of the repository they name as you need them. Nothing tells you the author's reasoning, on purpose.\n${REVIEW_ASK}\n${brief?.tail ?? ''}\nReply ${REVIEW_FORMAT}.` });
      if (reply === null) return `review step ${id}: the reviewer session did not finish${whyNot()}`;
      const verdict = reviewVerdict(reply);
      if (!verdict) return `review step ${id}: the reviewer gave an empty reply, which is no verdict`;
      rounds.push(reply.trim());
      if (verdict !== 'BLOCK' && !importantFindings(reply).length) break;
      if (round === 1) return `review step ${id}: a second review still has ${verdict === 'BLOCK' ? 'a BLOCK' : 'an important finding'}`;
      since = git(project, 'rev-parse', 'HEAD');
      findingsFile = path.join(out, 'findings.md');
      writeFileSync(findingsFile, `${reply.trim()}\n`);
      const own = [...new Set((await Promise.all(reviewed.map(briefOf))).flatMap((b) => ownOf(b?.tail)))];
      const fixRoute = await routeFor('implement', data);
      if (fixRoute.human) return `review step ${id}: ${fixRoute.human}`;
      const left = async (why) => {
        const aside = await putAside(`fix for review of step ${id}`, own);
        return `review step ${id}: ${why}${aside ? ` (its files are in git stash: ${aside})` : ''}`;
      };
      const dirtyNow = new Set(changedFiles(project));
      const fixed = await session({ role: 'implementer', label: `fix for review of step ${id}`, prompt: `Goal: fix the findings marked important in ${findingsFile}, each with a test that fails without the fix.\nOwn: ${own.join(', ')}\nChecks: the tests of the files you change.\n${NO_COMMIT}`, addDir: out, route: fixRoute, data });
      if (fixed === null || handoffResult(fixed) !== 'DONE') return left(`the fix for an important finding did not finish${fixed === null ? whyNot() : ''}`);
      const mixed = touched();
      if (mixed.length) return left(`the fix changed ${mixed.join(', ')}, which you had uncommitted, so none of it is committed`);
      const outside = changedFiles(project).filter((f) => f !== rel && !dirtyNow.has(f) && !covers(own, f));
      if (outside.length) return left(`the fix changed files outside Own: ${outside.slice(0, 10).join(', ')}`);
      const before = git(project, 'rev-parse', 'HEAD');
      try {
        const paths = changedFiles(project).filter((f) => !dirtyBefore.has(f) && covers(own, f));
        if (!paths.length || !commitOnly(project, paths, `fix(${stem}): findings of the review of step ${id}`)) return left('the fix changed nothing');
      } catch (e) {
        return left(firstLine(e.stderr ?? e.message));
      }
      const changed = planChanged();
      const red = changed ? null : await redCheck(reviewed);
      if (changed || red) {
        // The commit is taken back and its files are put aside; no worker runs beside a review, so it is the last commit.
        undo(before, false);
        return left(changed ?? `the Check of step ${red} is red after the review fix, which is not committed`);
      }
    }
    if (dirtyBefore.has(target)) return `review step ${id}: you had ${target} uncommitted, so the verdict is not written over it`;
    const abs = path.join(project, target);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, rounds.length === 1 ? `${verdictFirst(rounds[0])}\n` : `${verdictFirst(rounds[1])}\n\nFirst round, fixed before the reply above:\n\n${verdictFirst(rounds[0])}\n`);
    const f = await finish(id, [target], `docs(${stem}): review verdict of step ${id}`, null, { groupOwn: [target] });
    if (!f.ok) return `review step ${id}: ${firstLine(f.why)}`;
    done.push(id);
    return null;
  };

  // Delivery: `go-getter pr` is the one way a branch is pushed and its pull request opened, and inside a run it holds until the unit
  // of the `delivery` answer is complete. Its model gates are off (the drive has its reviews) and it never merges.
  let delivery = null;
  let delivered = 0;
  const deliver = async () => {
    delivered = done.length;
    try { git(project, 'remote', 'get-url', 'origin'); } catch { return; }
    const dirty = git(project, 'status', '--porcelain').split('\n').filter(Boolean);
    if (dirty.length) {
      delivery = { ok: false, line: `not delivered: the checkout has ${dirty.length} uncommitted path${dirty.length > 1 ? 's' : ''} (${dirty[0]}), which would be committed with it; commit or remove them, then: go-getter pr` };
    } else {
      const r = await cli('pr', '--no-review', '--no-conform', '--title', `feat(${stem}): ${readPlan(file).feature?.title ?? stem}`, '--why', `Steps of ${rel} whose Checks passed, delivered by go-getter plan drive.`);
      const said = r.stdout.split('\n').findLast((l) => /^pr: (held|opened)/.test(l));
      // Pushed and opened, then red CI or a long wait: the pull request is there, and says so.
      const url = /the pull request stays open: (\S+)/.exec(r.stderr)?.[1];
      if (r.code === 0) delivery = { ok: true, line: said ?? 'pr: done' };
      else if (url) delivery = { ok: false, open: url, line: `pr open, but not green: ${url}: ${firstLine(r.stderr).replace(/; the pull request stays open: \S+/, '')}; fix that, then: go-getter pr` };
      else delivery = { ok: false, line: `not delivered: ${firstLine(r.stderr) || `pr exited ${r.code}`}; fix that, then: go-getter pr` };
    }
    log(`drive: ${delivery.line}`);
  };

  const isReview = (group) => group.executor === 'reviewer' || group.steps.every((id) => stepOf(id)?.class === 'review');
  // A step that needs a person is parked with its reason and everything else goes on: the person is asked once, for all of them.
  const parked = new Map();
  const parkedOwn = [];
  const unqueued = [];
  let held = [];
  const { sharedCached } = hostOp(host, 'headlessSession', { role: 'implementer', prompt: '' });
  const instructions = ['AGENTS.md', 'CLAUDE.md'].filter((f) => existsSync(path.join(project, f))).slice(0, 1);
  for (let told = false; ; told = true) {
    if (halted) return stop(halted);
    const scheduled = parse((await cli('plan', 'wave', rel, '--json')).stdout);
    if (!scheduled) return stop('plan wave gave no answer');
    held = (scheduled.held ?? []).filter((h) => h.code !== 'needs-open' && h.code !== 'out-of-range');
    if (!told) for (const h of held) log(`drive: known before any work: step ${h.step} needs a person (${h.code}): ${h.reason}`);
    const groups = (scheduled.waves?.[0]?.groups ?? []).filter((g) => !g.steps.some((id) => parked.has(id)));
    if (!groups.length) break;
    if (over()) return stop(halted);
    const data = branchData(groups.flatMap((g) => g.steps));
    for (const g of groups) {
      g.briefs = [];
      for (const id of g.steps) g.briefs.push({ id, ...(await briefOf(id)) });
      g.data = data;
      g.route = isReview(g) ? {} : await routeFor(stepOf(g.steps[0]).class, data, { capabilities: g.capabilities });
      g.files = isReview(g) ? [] : [...new Set(g.briefs.flatMap((b) => namedFiles(project, b.tail, { own: g.briefs.flatMap((x) => ownOf(x.tail)), skip: [rel] })))];
    }
    // The shared layer of the wave's workers: the project's instruction file and every file two or more of them were going to read.
    const workers = groups.filter((g) => !isReview(g));
    const sharedFiles = [...new Set([...instructions, ...workers.flatMap((g) => g.files).filter((f, _, all) => all.filter((x) => x === f).length > 1)])];
    const shared = fileBlock(project, sharedFiles);
    // Warm first: with a layer worth it, one worker starts alone and its siblings follow at its first reply, when the layer is cached.
    const warm = sharedCached && workers.length > 1 && shared.length >= WARM_MIN_CHARS;
    let release;
    const warmed = new Promise((r) => { release = r; });
    // What is likely to end in a question starts first, so the person can be told of it while the rest still runs. A plan has no field
    // for this: a step with no Check (finish-step refuses it), no Done-when or no path of its own, or one the owner queue already
    // names, is the sign. Otherwise plan order stays.
    const asked = (parse((await cli('plan', 'queue', 'list', '--json')).stdout) ?? []).filter((i) => !i.answer).map((i) => i.step);
    const doubts = (g) => g.briefs.filter((b) => { const s = stepOf(b.id); return !s.check || !s.doneWhen || asked.includes(b.id) || ownOf(b.tail).every((p) => p === 'not named'); }).length;
    const order = [...workers].sort((a, b) => doubts(b) - doubts(a));
    let next = 0;
    const one = async () => {
      for (;;) {
        const index = next;
        next += 1;
        const g = order[index];
        if (!g) return;
        // Where the checkout is shared, the unfinished files of the other workers do not refuse this step.
        const beside = slots ? [] : [...new Set([...parkedOwn, ...workers.filter((o) => o !== g).flatMap((o) => o.briefs.flatMap((b) => ownOf(b.tail)))])];
        const trouble = await work(g, { shared, sharedFiles, beside, gate: warm && index > 0 ? warmed : null, onFirst: index === 0 ? release : undefined, expectHit: warm && index > 0 }).finally(index === 0 ? release : () => {});
        if (trouble) for (const id of g.steps) parked.set(id, trouble);
        if (trouble) parkedOwn.push(...g.briefs.flatMap((b) => ownOf(b.tail)));
      }
    };
    // Keep the shared layer warm while a long wave runs: a later wave, or a second worker, reads it for a tenth of what writing it costs.
    const pingRole = workers[0]?.executor ?? 'implementer';
    const pings = [];
    const ping = warm && !workers[0].route.human ? setInterval(() => { pings.push(session({ role: pingRole, shared, route: workers[0].route, data, quiet: true, label: 'keep the shared layer warm', prompt: 'Reply with the single word ok and do nothing else.' })); }, PING_MS) : null;
    try {
      await Promise.all(Array.from({ length: Math.max(1, Math.min(maxConcurrent, order.length)) }, one));
      // A review reads and may fix the checkout, so it starts when the workers of its wave have ended, one review at a time.
      for (const g of groups.filter(isReview)) {
        const trouble = await review(g);
        if (trouble) for (const id of g.steps) parked.set(id, trouble);
      }
    } finally {
      if (ping) clearInterval(ping);
      // A ping still in flight is a paid session: it is in the report, so the drive waits for it.
      await Promise.all(pings);
    }
    if (halted) return stop(halted);
    if (done.length > delivered) await deliver();
  }
  // Work an earlier drive committed and could not deliver is tried again.
  if (!delivery && planCommits().length) {
    let ahead = false;
    try { git(project, 'diff', '--quiet', `origin/${base.name}...HEAD`); } catch { ahead = true; }
    if (ahead) await deliver();
  }

  // What waits for a person: the steps the plan holds for one, and the steps parked on the way. Each with what it keeps from running.
  const steps = readPlan(file).steps;
  const open = steps.filter((x) => x.state !== 'done');
  const behind = (id) => {
    const seen = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const x of open) if (!seen.has(x.id) && x.needs.some((n) => seen.has(String(n).replace(/^.*#/, '')))) { seen.add(x.id); grew = true; }
    }
    seen.delete(id);
    return [...seen];
  };
  const items = [
    ...held.map((h) => ({ step: h.step, kind: 'held by the plan', reason: h.reason, blocks: behind(h.step) })),
    ...[...parked].map(([step, reason]) => ({ step, kind: 'parked by the drive', reason, blocks: behind(step) })),
  ];
  const waiting = new Set(items.flatMap((x) => [x.step, ...x.blocks]));
  // Read before the run is ended: what was decided on a recommendation, by a worker or by the preflight, and is still unanswered.
  const choices = (parse((await cli('plan', 'queue', 'list', '--json')).stdout) ?? []).filter((i) => i.class === 'default' && !i.answer).concat(unqueued);
  const meter = { interruptions: items.length ? 1 : 0, items: items.length, done: done.length, waiting: waiting.size };
  if (!items.length) {
    await cli('plan', 'stop', rel);
    const failed = delivery && !delivery.ok ? { reason: delivery.open ? 'the steps are done and the pull request is open but not green' : 'the steps are done and the pull request is not open' } : null;
    return { ok: !failed, ...failed, done, sessions, items, meter, choices, delivery };
  }
  for (const x of items.filter((y) => y.kind === 'parked by the drive')) {
    await cli('plan', 'queue', 'add', '--class', 'blocking', '--step', x.step, '--question', `step ${x.step} did not finish: ${firstLine(x.reason)}`, '--proceeds', 'every step that does not need it was run');
  }
  await cli('plan', 'state', rel);
  log(`drive: stopped once, for ${items.length} item${items.length > 1 ? 's' : ''}`);
  return { ok: false, reason: `${items.length} item${items.length > 1 ? 's' : ''} need${items.length > 1 ? '' : 's'} a person`, done, sessions, items, meter, choices, delivery, plan: rel };
}

export function driveReport({ ok, reason, done, sessions, items = [], meter = null, plan = '', choices = [], delivery = null }) {
  const tokens = sessions.reduce((n, s) => n + s.tokens, 0);
  const usd = sessions.reduce((n, s) => n + s.usd, 0);
  return [
    ...sessions.filter((s) => !s.ping).map((s) => `${s.role} ${s.label}: ${s.seconds} s, ${s.tokens} tokens, $${s.usd.toFixed(2)}${s.firstRead === null || s.firstRead === undefined ? '' : `, first request read ${s.firstRead} tokens from cache after ${s.firstAfter} s`}${s.missed ? ', MISSED the shared layer' : ''}${s.exit ? `, exit ${s.exit}` : ''}`),
    ...(sessions.some((s) => s.ping) ? [`keep-warm pings: ${sessions.filter((s) => s.ping).length}, ${sessions.filter((s) => s.ping).reduce((n, s) => n + s.tokens, 0)} tokens, $${sessions.filter((s) => s.ping).reduce((n, s) => n + s.usd, 0).toFixed(2)}`] : []),
    ...(items.length ? [`needs you: ${items.length} item${items.length > 1 ? 's' : ''}, in one stop`, ...items.map((x) => `- step ${x.step} (${x.kind}): ${String(x.reason).trim().split('\n')[0]}${x.blocks.length ? `; keeps step${x.blocks.length > 1 ? 's' : ''} ${x.blocks.join(', ')} from running` : ''}`), `continue with: go-getter plan drive ${plan}`] : []),
    ...(choices.length ? [`decided on a recommendation, reverse any you disagree with:`, ...choices.map((c) => `- ${c.step ? `step ${c.step}: ` : ''}${c.question} -> ${c.recommendation}`)] : []),
    ...(delivery ? [delivery.line] : []),
    `drive: ${ok ? 'finished' : `stopped (${reason})`}; steps done: ${done.length ? done.join(', ') : 'none'}; ${sessions.filter((s) => !s.ping).length} model sessions, ${tokens} tokens, $${usd.toFixed(2)}`,
    ...(meter ? [`meter: interruptions ${meter.interruptions}, items ${meter.items}, steps done ${meter.done}, steps waiting ${meter.waiting}`] : []),
  ].join('\n');
}
