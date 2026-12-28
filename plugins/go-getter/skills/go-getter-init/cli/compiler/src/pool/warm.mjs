// Warm slots: keeps `warm` free slots ready on the current base, so an acquire finds one at once. A cold slot is created, a free slot
// behind the base is moved to it, and the `warm-command` runs in each slot that was created or refreshed (once per create or refresh,
// never per acquire). Warming never makes a slot cold: `available` only goes down when slots are claimed.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fetchOrigin } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { clearWarming, ensurePoolRoot, makingSlot, markWarming, openLog } from './lease.mjs';
import { forgetGoneSlots } from './gone.mjs';
import { single, withLock } from './lock.mjs';
import { baseRef, classify, mainCheckout, slotsRoot } from './state.mjs';
import { git } from './git.mjs';


// One warm at a time. The global lock is held to create or move a slot, never while the warm command runs.
export function warm(cwd, { log = () => {} } = {}) {
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  const out = { created: [], refreshed: [], ran: [] };
  if (config.warm <= 0) return out;
  return single(main, 'warm', () => {
    fetchOrigin(main); // outside the lock
    let free = 0;
    let n = 1;
    // Creates or refreshes the next slot that needs it, marked as warming; null when enough are ready.
    const next = () => {
      forgetGoneSlots(main);
      const ref = baseRef(main, config);
      const sha = git(main, 'rev-parse', `${ref}^{commit}`);
      while (n <= config.size && free < config.warm) {
        const s = classify(main, config, n++, { base: ref });
        if (s.state === 'free') {
          free++;
          if (s.warming || git(s.dir, 'rev-parse', 'HEAD') === sha) continue;
          git(s.dir, 'checkout', '-q', '--detach', sha);
          out.refreshed.push(s.slot);
        } else if (s.state === 'cold') {
          ensurePoolRoot(main);
          mkdirSync(slotsRoot(main), { recursive: true });
          makingSlot(main, s.slot, s.dir, () => git(main, 'worktree', 'add', '--detach', s.dir, sha));
          free++;
          out.created.push(s.slot);
        } else continue;
        if (!config.warmCommand) continue;
        markWarming(main, s.slot);
        return s;
      }
      return null;
    };
    for (let s = withLock(main, next); s; s = withLock(main, next)) runWarm(s);
    return out;
  }, { busy: { ...out, busy: true } });
  function runWarm(s) {
    try {
      // Only stderr is read, for the failure's first line; its size is not limited.
      execFileSync('sh', ['-c', config.warmCommand], { cwd: s.dir, stdio: ['ignore', 'ignore', 'pipe'], timeout: 600000, maxBuffer: Infinity });
      out.ran.push(s.slot);
    } catch (err) {
      log(`warm command failed in ${s.slot}: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    } finally {
      clearWarming(main, s.slot);
    }
  }
}

// Starts a top-up that outlives this process, logging to <pool>/warm.log; returns at once.
export function warmInBackground(cwd, cli) {
  const main = mainCheckout(cwd);
  const fd = openLog(main, 'warm.log');
  spawn(process.execPath, [cli, 'pool', 'warm', '--sync'], { cwd, env: { ...process.env, GO_GETTER_POOL_LOG: '1' }, detached: true, stdio: ['ignore', fd, fd] }).unref();
}
