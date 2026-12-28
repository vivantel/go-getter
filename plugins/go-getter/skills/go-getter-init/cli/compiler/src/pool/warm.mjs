// Warm slots: keeps `warm` free slots ready on the current base, so an acquire finds one at once. A cold slot is created, a free slot
// behind the base is moved to it, and the `warm-command` runs in each slot that was created or refreshed. A slot whose command failed
// stays marked and is run again. Warming never makes a slot cold: `available` only goes down when slots are claimed.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fetchOrigin } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { clearWarming, clearWarmMark, ensurePoolRoot, isWarming, makingSlot, markWarming, openLog, readLease, readWarmMark, setWarmMark } from './lease.mjs';
import { forgetGoneSlots } from './gone.mjs';
import { single, withLock } from './lock.mjs';
import { baseRef, classify, mainCheckout, operations, slotDir, slotName, slotNumbers, slotsRoot } from './state.mjs';
import { git, gitRaw, tryGit } from './git.mjs';


// Runs the warm command in a slot already marked as warming; marked `due` until it ends, `failed` when it fails.
function runWarm(main, config, slot, dir, log) {
  try {
    setWarmMark(main, slot, 'due');
    // Only stderr is read, for the failure's first line; its size is not limited.
    execFileSync('sh', ['-c', config.warmCommand], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], timeout: 600000, maxBuffer: Infinity });
    clearWarmMark(main, slot);
    return true;
  } catch (err) {
    setWarmMark(main, slot, 'failed');
    log(`warm command failed in ${slot}: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    return false;
  } finally {
    clearWarming(main, slot);
  }
}

// Claimed slots still waiting for their warm command (`due`); the caller holds the `warm` lock.
const isDue = (main, slot) => readWarmMark(main, slot) === 'due' && Boolean(readLease(main, slot)) && !isWarming(main, slot);
const dueSlots = (main, config) => (config.warmCommand ? slotNumbers(main, config).map(slotName).filter((slot) => isDue(main, slot)) : []);

function warmDue(main, config, log, ran) {
  if (!config.warmCommand) return;
  const next = () => {
    for (const slot of dueSlots(main, config)) {
      markWarming(main, slot);
      return slot;
    }
    return null;
  };
  for (let slot = withLock(main, next); slot; slot = withLock(main, next)) {
    if (runWarm(main, config, slot, slotDir(main, slot), log)) ran.push(slot);
  }
}

// Warms the slot an acquire just claimed, and no other. With another warm running, that one takes it when it is done with its own.
// A failure is reported, never thrown: the claim stands.
export function warmClaimed(main, config, log, slot) {
  try {
    const mine = single(main, 'warm', () => withLock(main, () => {
      if (!config.warmCommand || !isDue(main, slot)) return false;
      markWarming(main, slot);
      return true;
    }), { busy: false, waitMs: 500 });
    if (mine) runWarm(main, config, slot, slotDir(main, slot), log);
  } catch (err) {
    log(`${slot} is not warmed: ${String(err.message).split('\n')[0]}`);
  }
}

// Moves a detached, clean main checkout to the base, unless it holds commits that are neither in the base nor on a remote.
function syncMain(main, config, log) {
  const skip = (why) => {
    log(`main checkout not moved: ${why}`);
    return null;
  };
  try {
    const branch = tryGit(main, 'symbolic-ref', '-q', '--short', 'HEAD');
    if (branch !== null) return skip(`it is on branch ${branch}`);
    const busy = operations(main);
    if (busy.length) return skip(`it has a ${busy[0].op} in progress`);
    const sha = git(main, 'rev-parse', `${baseRef(main, config)}^{commit}`);
    if (git(main, 'rev-parse', 'HEAD') === sha) return null;
    // Untracked files stay where they are: the checkout itself refuses to write over one.
    if (gitRaw(main, 'status', '--porcelain', '--untracked-files=no')) return skip('it has changes to tracked files');
    if (git(main, 'rev-list', 'HEAD', '--not', sha, '--remotes')) return skip('it holds commits that are neither in the base nor on a remote');
    git(main, 'checkout', '-q', '--detach', '--no-overwrite-ignore', sha);
    return sha;
  } catch (err) {
    return skip(String(err.stderr || err.message).trim().split('\n')[0]);
  }
}

// One warm at a time. The global lock is held to create or move a slot, never while the warm command runs.
export function warm(cwd, { log = () => {} } = {}) {
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  const out = { created: [], refreshed: [], ran: [] };
  if (config.warm <= 0 && !config.syncMain) return out;
  const done = single(main, 'warm', () => {
    fetchOrigin(main); // outside the lock
    if (config.syncMain) {
      const synced = withLock(main, () => syncMain(main, config, log));
      if (synced) out.synced = synced;
    }
    let free = 0;
    let n = 1;
    // Creates or refreshes the next slot that needs it, marked as warming; null when enough are ready.
    const next = () => {
      forgetGoneSlots(main);
      const ref = baseRef(main, config);
      const sha = git(main, 'rev-parse', `${ref}^{commit}`);
      while (n <= config.size && free < config.warm) {
        const s = classify(main, config, n++, { base: ref });
        if (s.releasing) continue;
        if (s.state === 'free') {
          free++;
          if (s.warming) continue;
          const behind = git(s.dir, 'rev-parse', 'HEAD') !== sha;
          if (!behind && !readWarmMark(main, s.slot)) continue;
          if (behind) {
            git(s.dir, 'checkout', '-q', '--detach', sha);
            out.refreshed.push(s.slot);
          }
        } else if (s.state === 'cold') {
          ensurePoolRoot(main);
          mkdirSync(slotsRoot(main), { recursive: true });
          clearWarmMark(main, s.slot);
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
    for (let s = withLock(main, next); s; s = withLock(main, next)) {
      if (runWarm(main, config, s.slot, s.dir, log)) out.ran.push(s.slot);
    }
    warmDue(main, config, log, out.ran);
    return out;
  }, { busy: { ...out, busy: true } });
  // An acquire that found the lock held just as this warm finished left its slot marked: take it now.
  while (!done.busy && dueSlots(main, config).length) {
    if (!single(main, 'warm', () => { warmDue(main, config, log, done.ran); return true; }, { busy: false })) break;
  }
  return done;
}

// Starts a top-up that outlives this process, logging to <pool>/warm.log; returns at once.
export function warmInBackground(cwd, cli) {
  const main = mainCheckout(cwd);
  const fd = openLog(main, 'warm.log');
  spawn(process.execPath, [cli, 'pool', 'warm', '--sync'], { cwd, env: { ...process.env, GO_GETTER_POOL_LOG: '1' }, detached: true, stdio: ['ignore', fd, fd] }).unref();
}
