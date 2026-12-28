// The project's own commands (`pool-on-claim`, `pool-on-release`), run outside the lock with the slot in the environment. Bounded in
// time, their output goes to <pool>/hooks.log, and a failure is reported and never blocks the claim or the release. A slot whose release
// command still runs is marked `releasing` and is not handed out.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync } from 'node:fs';
import { cleanGitEnv } from '../git-env.mjs';
import { clearReleasing, markReleasing, openLog, releasingPidFile } from './lease.mjs';
import { slotDir } from './state.mjs';

const TIMEOUT_MS = 120000;
const limit = (env = process.env) => (env.GO_GETTER_TEST_MODE === '1' && Number(env.GO_GETTER_POOL_HOOK_TIMEOUT_MS)) || TIMEOUT_MS;

export const warnDefault = (m) => console.error(`pool: ${m}`);

const epochOf = (lease) => lease?.epoch ?? (lease?.claimedAt ? Math.floor(Date.parse(lease.claimedAt) / 1000) : '');

function runHook(main, answer, command, { slot, lease, how = '', pidFile, log }) {
  const fail = (why) => log(`${answer} failed for ${slot}: ${why} (output in .go-getter/pool/hooks.log)`);
  let fd;
  try {
    const dir = slotDir(main, slot);
    fd = openLog(main, 'hooks.log');
    const env = { ...cleanGitEnv(process.env), GO_GETTER_POOL_SLOT: slot, GO_GETTER_POOL_BRANCH: lease?.branch ?? '', GO_GETTER_POOL_EPOCH: String(epochOf(lease)), GO_GETTER_POOL_HOW: how };
    // The shell writes its pid where asked, so the mark outlives a go-getter that is killed while the command still runs.
    const args = pidFile ? ['-c', 'echo $$ > "$1"; exec sh -c "$2"', 'sh', pidFile, command] : ['-c', command];
    const ms = limit();
    // A process group of its own, so a timeout stops what the command started too. No pipes: nothing can hold the call open.
    const r = spawnSync('sh', args, { cwd: existsSync(dir) ? dir : main, env, stdio: ['ignore', fd, fd], timeout: ms, killSignal: 'SIGKILL', detached: true });
    if (r.error?.code === 'ETIMEDOUT') {
      try { process.kill(-r.pid, 'SIGKILL'); } catch { /* the group is gone */ }
      fail(`timed out after ${ms / 1000}s`);
    } else if (r.error || r.status !== 0) fail(r.error?.message ?? (r.signal ? `stopped by ${r.signal}` : `exit ${r.status}`));
  } catch (err) {
    fail(String(err.message).split('\n')[0]);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function claimed(main, config, slot, lease, log = warnDefault) {
  if (config.onClaim) runHook(main, 'pool-on-claim', config.onClaim, { slot, lease, log });
}

// Frees collected under the lock (`add`), their release commands run after it: `fn(releases)` takes and leaves the lock itself.
export function withReleases(main, config, fn, log = warnDefault) {
  const queue = [];
  const releases = {
    add(slot, lease, how) {
      if (!config.onRelease) return;
      markReleasing(main, slot, limit());
      queue.push({ slot, lease, how });
    },
  };
  try {
    return fn(releases);
  } finally {
    for (const { slot, lease, how } of queue) {
      try {
        runHook(main, 'pool-on-release', config.onRelease, { slot, lease, how, pidFile: releasingPidFile(main, slot), log });
      } finally {
        clearReleasing(main, slot);
      }
    }
  }
}
