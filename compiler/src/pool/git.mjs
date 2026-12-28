// Every git call of the pool: bounded in time (a hung git must not hold the lock or a command for good) and not in output size. A call
// that timed out is an error everywhere, `tryGit` included: read as "no such ref" it could free a slot whose work was never looked at.
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../git-env.mjs';

// Long enough for a checkout or a bundle of a large repository.
const TIMEOUT_MS = 120000;
const limit = (env = process.env) => (env.GO_GETTER_TEST_MODE === '1' && Number(env.GO_GETTER_POOL_GIT_TIMEOUT_MS)) || TIMEOUT_MS;

// Untrimmed output (`status --porcelain` lines start with a space).
export function gitRaw(cwd, ...args) {
  const timeout = limit();
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env), timeout, killSignal: 'SIGKILL', maxBuffer: Infinity });
  } catch (err) {
    if (err.code === 'ETIMEDOUT') Object.assign(err, { message: `git ${args[0]} timed out after ${timeout / 1000}s in ${cwd}`, stderr: '' });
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
