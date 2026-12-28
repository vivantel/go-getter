// Every git call of the pool: bounded in time (a hung git must not hold the lock or a command for good) and not in output size. A call
// that timed out is an error everywhere, `tryGit` included: read as "no such ref" it could free a slot whose work was never looked at.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { cleanGitEnv } from '../git-env.mjs';

// Long enough for a checkout or a bundle of a large repository.
const TIMEOUT_MS = 120000;
const limit = (env = process.env) => (env.GO_GETTER_TEST_MODE === '1' && Number(env.GO_GETTER_POOL_GIT_TIMEOUT_MS)) || TIMEOUT_MS;

// How long a git that was told to stop may take before it is killed.
const GRACE_MS = 5000;
// Commands that write get SIGTERM first, so git removes its own lock files; a child process of our own can escalate, a sync call cannot.
const WRITES = new Set(['switch', 'checkout', 'reset', 'clean', 'worktree', 'merge', 'rebase', 'cherry-pick', 'revert', 'bisect', 'am', 'branch', 'bundle', 'update-ref']);
// The forms of those commands that only read: they run directly, the watcher costs a process start on every hook.
const READS = { worktree: ['list'], branch: ['--show-current', '--list', '--contains', '--format'], bundle: ['verify', 'list-heads'] };
export const isWrite = (args) => WRITES.has(args[0]) && !(READS[args[0]] ?? []).some((r) => args[1] === r || args[1]?.startsWith(`${r}=`));
const WATCH = `const {spawn} = require('node:child_process');
const [ms, grace, ...args] = process.argv.slice(1);
const git = spawn('git', args, { stdio: 'inherit' });
let late = false;
const stop = setTimeout(() => { late = true; git.kill('SIGTERM'); setTimeout(() => git.kill('SIGKILL'), Number(grace)); }, Number(ms));
git.on('exit', (code) => { clearTimeout(stop); process.exit(late ? 124 : code ?? 1); });`;

// What a stopped command may have left behind, with the way to clear it.
function leftovers(cwd, args) {
  let found = '';
  try {
    const lock = path.join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: cleanGitEnv(process.env), timeout: GRACE_MS }).trim(), 'index.lock');
    if (existsSync(lock)) found += `; it left a lock: once no git runs there, remove ${lock}`;
  } catch { /* no repository here to look in */ }
  const added = args[0] === 'worktree' && args[1] === 'add' && args.find((a) => /pool-\d+$/.test(a));
  if (added) found += `; if the slot is left locked: git worktree unlock ${added} && git worktree remove --force ${added}`;
  return found;
}

// Untrimmed output (`status --porcelain` lines start with a space).
export function gitRaw(cwd, ...args) {
  const timeout = limit();
  const writes = isWrite(args);
  const options = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env), killSignal: 'SIGKILL', maxBuffer: Infinity, timeout: writes ? timeout + 2 * GRACE_MS : timeout };
  try {
    return writes ? execFileSync(process.execPath, ['-e', WATCH, '--', String(timeout), String(GRACE_MS), ...args], options) : execFileSync('git', args, options);
  } catch (err) {
    if (err.code === 'ETIMEDOUT' || (writes && err.status === 124)) Object.assign(err, { code: 'ETIMEDOUT', message: `git ${args[0]} timed out after ${timeout / 1000}s in ${cwd}${leftovers(cwd, args)}`, stderr: '' });
    // Callers report the first line: it names the git command, not the watcher that ran it.
    else if (writes) err.message = `Command failed: git ${args.join(' ')}\n${err.stderr ?? ''}`;
    throw err;
  }
}

export const git = (cwd, ...args) => gitRaw(cwd, ...args).trim();

export const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch (err) {
    if (err.code === 'ETIMEDOUT') throw err;
    return null;
  }
};
