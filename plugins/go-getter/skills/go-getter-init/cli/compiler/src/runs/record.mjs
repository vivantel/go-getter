// The run record (decision 0130): "a person started an autonomous run on this plan range", kept per user outside git, per
// project, beside the approvals store (same location, 0700 directory, 0600 file, atomic replace). The hook reads it; an
// agent cannot write it (the hook refuses `go-getter run end`, a start on an unapproved plan or with --grant, and any call that opens the store directory).
// It holds ids, numbers and one path (`transcript`, where the host keeps the session's transcript; `run status --json` and
// `plan status --json` print it): no command output, prompt or file content.
//
// Shape of a project's entry: { active: record | null, last: record | null } where a record is
// { plan, steps, through, startedAt, timeoutAt, spendCapUsd, grants, branches?, counters?, stop?, endedAt?, endReason? }. `branches`
// are the branches the run has been worked on in this folder: a reused worktree on none of them may start another plan. `counters` holds
// per-step numbers for the stop rules: { attempts: { <step>: n }, denials: { <step>: { <guardrail id>: n } } }.
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../git-env.mjs';
import { storeDir } from '../secrets/approvals.mjs';

const VERSION = 1;
export const DEFAULT_HOURS = 8;
export const MAX_HOURS = 72;
export const runsFile = (env = process.env) => path.join(storeDir(env), 'runs.json');
const keyOf = (project) => realpathSync(project);

function read(env) {
  try {
    const data = JSON.parse(readFileSync(runsFile(env), 'utf8'));
    return data?.version === VERSION && data.projects && typeof data.projects === 'object' ? data : { version: VERSION, projects: {} };
  } catch {
    return { version: VERSION, projects: {} };
  }
}

function write(data, env) {
  const dir = storeDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = runsFile(env);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const expired = (record, now) => Date.parse(record.timeoutAt) <= now.getTime();

// The project's run state with expiry applied: an active record past its timeout becomes `last` (endReason "timeout") and is
// written back, so a later reader never sees it as active.
function load(project, env, now) {
  const data = read(env);
  const key = keyOf(project);
  const entry = data.projects[key] ?? { active: null, last: null };
  if (entry.active && expired(entry.active, now)) {
    entry.last = { ...entry.active, endedAt: entry.active.timeoutAt, endReason: 'timeout' };
    entry.active = null;
    data.projects[key] = entry;
    write(data, env);
  }
  return { data, key, entry };
}

// The active run of `project`, or null (none started, ended, or timed out).
export const activeRun = (project, { env = process.env, now = () => new Date() } = {}) => load(project, env, now()).entry.active;
// The run that ended last (for the report), or null.
export const lastRun = (project, { env = process.env, now = () => new Date() } = {}) => load(project, env, now()).entry.last;

// Starts a run. `steps` are the plan step ids the run covers, in order. Refuses while one is active for the project.
export function startRun(project, { plan, steps, through, hours = DEFAULT_HOURS, spendCapUsd = null, grants = [], spendMetered = null, approval = null, branch = '' }, { env = process.env, now = () => new Date(), replace = null } = {}) {
  if (typeof plan !== 'string' || !plan) throw new Error('a run needs a plan');
  if (!Array.isArray(steps) || !steps.length || steps.some((s) => typeof s !== 'string')) throw new Error('a run needs at least one step');
  if (!(Number.isFinite(hours) && hours > 0 && hours <= MAX_HOURS)) throw new Error(`the timeout must be above 0 and at most ${MAX_HOURS} hours`);
  const t = now();
  const { data, key, entry } = load(project, env, t);
  // `replace` is the start time of the one run judged left behind: any other active run still refuses.
  if (entry.active && entry.active.startedAt !== replace) throw new Error(`a run is already active for this project (plan ${entry.active.plan}, until ${entry.active.timeoutAt}); end it first with: go-getter plan stop ${entry.active.plan}`);
  const record = { plan, steps, through: through ?? steps.at(-1), startedAt: t.toISOString(), timeoutAt: new Date(t.getTime() + hours * 3600_000).toISOString(), spendCapUsd, grants: [...new Set(grants)], ...(approval ? { approval } : {}), ...(spendMetered === false ? { spendMetered: false } : {}), ...(branch ? { branches: [branch] } : {}) };
  const replaced = entry.active ? { ...entry.active, endedAt: t.toISOString(), endReason: 'replaced' } : entry.last;
  data.projects[key] = { active: record, last: replaced };
  write(data, env);
  return record;
}

const real = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

// Whether `arg`, a plan path as typed in `cwd`, is the plan of `run`, however it is spelled.
export const isRunPlan = (run, project, cwd, arg) => real(path.resolve(cwd, arg)) === real(path.resolve(project, run.plan));

// Whether the worktree has moved on from `run`: it is on a branch the run was never worked on. A detached HEAD, or a run that
// recorded no branch, proves nothing.
export const leftBehind = (run, branch) => !!branch && !!run?.branches?.length && !run.branches.includes(branch);

// The branch of `dir`, or '' when HEAD is detached. Recording and comparing both use this: `rev-parse --abbrev-ref` answers
// `heads/<name>` when a tag has the same name, which read as another branch.
export function branchOf(dir) {
  try {
    return execFileSync('git', ['branch', '--show-current'], { cwd: dir, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// Adds `branch` to the branches of the active run on `plan` (a run may change branch between its steps). Called only where the
// plan is named or a step of it is finished: a bare `plan run` in a reused worktree must not tie the old run to the new branch.
export function noteBranch(project, plan, branch, { env = process.env, now = () => new Date() } = {}) {
  const { data, key, entry } = load(project, env, now());
  const run = entry.active;
  if (!branch || !run || run.plan !== plan || !run.branches || run.branches.includes(branch)) return;
  run.branches.push(branch);
  data.projects[key] = entry;
  write(data, env);
}

// Ended without anyone asking for its report: `plan stop` still writes it.
export const owesReport = (run) => run?.endReason === 'timeout' || run?.endReason === 'slot released';

// Ends the active run; returns the finished record, or null when none was active.
export function endRun(project, { reason = 'ended', env = process.env, now = () => new Date() } = {}) {
  const t = now();
  const { data, key, entry } = load(project, env, t);
  if (!entry.active) return null;
  const finished = { ...entry.active, endedAt: t.toISOString(), endReason: reason };
  data.projects[key] = { active: null, last: finished };
  write(data, env);
  return finished;
}

// Counts one event against the active run (a fix attempt, or a denial by `key`) for `step`; returns the new count, or null
// when no run is active or `step` is not in its range. Numbers and ids only.
export function noteEvent(project, kind, step, key = null, { env = process.env, now = () => new Date() } = {}) {
  const { data, key: slot, entry } = load(project, env, now());
  const run = entry.active;
  if (!run || !run.steps.includes(step)) return null;
  const counters = (run.counters ??= { attempts: {}, denials: {} });
  let count;
  if (kind === 'attempt') count = counters.attempts[step] = (counters.attempts[step] ?? 0) + 1;
  else {
    const per = (counters.denials[step] ??= {});
    count = per[key] = (per[key] ?? 0) + 1;
  }
  data.projects[slot] = entry;
  write(data, env);
  return count;
}

// Records a red check whose cause is outside the diff (plan step S4): it counts no fix attempt, and `run next` stops on it as
// `external-red` with this cause (one line, at most 200 characters). Returns the cause, or null when no run is active or `step` is not in it.
export function noteExternal(project, step, cause, { env = process.env, now = () => new Date() } = {}) {
  const { data, key: slot, entry } = load(project, env, now());
  const run = entry.active;
  if (!run || !run.steps.includes(step)) return null;
  const text = String(cause).replace(/\s+/g, ' ').trim().slice(0, 200);
  (run.counters ??= { attempts: {}, denials: {} }).external = { ...run.counters.external, [step]: text };
  data.projects[slot] = entry;
  write(data, env);
  return text;
}

// Records why `run next` stopped, for the report: { code, step, at }.
export function noteStop(project, stop, { env = process.env, now = () => new Date() } = {}) {
  const t = now();
  const { data, key, entry } = load(project, env, t);
  if (!entry.active) return;
  entry.active.stop = { ...stop, at: t.toISOString() };
  data.projects[key] = entry;
  write(data, env);
}

// Records that the active run used the approval for command shape `id` (a run grant or a remembered one); ids only, once each.
export function noteUse(project, id, { env = process.env, now = () => new Date() } = {}) {
  const { data, key, entry } = load(project, env, now());
  if (!entry.active) return;
  const used = (entry.active.used ??= []);
  if (used.includes(id)) return;
  used.push(id);
  data.projects[key] = entry;
  write(data, env);
}

// Records one gate result of `ship` on the active run: { gate, status: 'pass'|'fail'|'skipped', at }. Names and statuses only.
export function noteGate(project, gate, status, { env = process.env, now = () => new Date() } = {}) {
  const t = now();
  const { data, key, entry } = load(project, env, t);
  if (!entry.active) return null;
  const gates = (entry.active.gates ??= []);
  gates.push({ gate, status, at: t.toISOString() });
  if (gates.length > 50) gates.splice(0, gates.length - 50);
  data.projects[key] = entry;
  write(data, env);
  return gates.length;
}

// Changes the active run in place: `fn(run)` mutates it and returns a value; returns that value, or null when no run is active.
// The one writer the owner queue (runs/queue.mjs) uses, so a run's items live in its record.
export function updateActive(project, fn, { env = process.env, now = () => new Date() } = {}) {
  const { data, key, entry } = load(project, env, now());
  if (!entry.active) return null;
  const out = fn(entry.active);
  data.projects[key] = entry;
  write(data, env);
  return out ?? true;
}

// A step the run skips because a command shape it needs was not on the start sheet (plan step S7): { <step>: <shape id> }.
export function noteSkipped(project, step, shape, { env = process.env, now = () => new Date() } = {}) {
  return updateActive(project, (run) => {
    if (!run.steps.includes(step)) return null;
    (run.counters ??= { attempts: {}, denials: {} }).skipped = { ...run.counters.skipped, [step]: shape };
    return shape;
  }, { env, now });
}

// A person grants a shape mid-run (answering a queue item): the shape joins the grants and the steps skipped for it are back in play.
export function grantShape(project, shape, { env = process.env, now = () => new Date() } = {}) {
  return updateActive(project, (run) => {
    if (!run.grants.includes(shape)) run.grants.push(shape);
    const skipped = run.counters?.skipped ?? {};
    for (const [step, s] of Object.entries(skipped)) if (s === shape) delete skipped[step];
    return shape;
  }, { env, now });
}

// One tool call of the parent session, counted in the run record (plan step S11): the record, not the session, holds the count, so a
// resumed or compacted session adds to the same number. Returns the new count, or null when no run is active.
// `transcript` is the path of that session's transcript as the hook's payload gives it: the context stop measures the session's size
// from it (`contextSize`). The latest call wins, so a fresh session replaces the path of the one before.
export function noteCall(project, { env = process.env, now = () => new Date(), transcript } = {}) {
  return updateActive(project, (run) => {
    const counters = (run.counters ??= { attempts: {}, denials: {} });
    if (typeof transcript === 'string' && transcript) run.transcript = transcript;
    return (counters.calls = (counters.calls ?? 0) + 1);
  }, { env, now });
}

// A question put to the owner through the host's question tool, and the answer a person gave there: the agent may record that many
// queue answers (the hook allows `plan queue answer` while asks outnumber recorded answers). Counts only, never text.
export function noteHostAsk(project, { env = process.env, now = () => new Date() } = {}) {
  return updateActive(project, (run) => {
    const counters = (run.counters ??= { attempts: {}, denials: {} });
    return (counters.hostAsks = (counters.hostAsks ?? 0) + 1);
  }, { env, now });
}
export const hostAnswerAvailable = (run) => (run?.counters?.hostAsks ?? 0) > (run?.counters?.hostAnswers ?? 0);
export function useHostAnswer(project, { env = process.env, now = () => new Date() } = {}) {
  return updateActive(project, (run) => {
    const counters = (run.counters ??= { attempts: {}, denials: {} });
    return (counters.hostAnswers = (counters.hostAnswers ?? 0) + 1);
  }, { env, now });
}

// Records that a `continue` stop was returned: a phase boundary is stopped on once, and a context stop starts a fresh count and forgets
// the transcript it measured.
export function noteContinue(project, kind, phase, { env = process.env, now = () => new Date() } = {}) {
  return updateActive(project, (run) => {
    const counters = (run.counters ??= { attempts: {}, denials: {} });
    if (kind === 'phase') run.phaseStops = [...new Set([...(run.phaseStops ?? []), phase])];
    else {
      counters.callsBase = counters.calls ?? 0;
      // The transcript measured is the stopped session's: the fresh session's first counted call names its own. Without one (a host
      // with no hook), a stale path would stop every later `plan run` on the old session's size, so the call count decides instead.
      delete run.transcript;
    }
    return true;
  }, { env, now });
}
