// The one lock around every mutation of worktrees and pool slots (decision draft-wp-pool-is-a-mode-of-worktree-new). `mkdir` is atomic;
// the owner (pid plus the process's start stamp) is written inside, so a holder that died is taken over at once instead of waited out.
// A lock with no readable owner (a holder from before owners were written, or one caught between mkdir and the write) falls back to
// the age rule: older than STALE_MS belongs to a process that died. The start stamp (Linux /proc) tells a reused pid from the holder.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';

const STALE_MS = 60000;

// The Linux start time of a process in clock ticks, null where /proc is not available.
export function startStamp(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Whether the process recorded as { pid, start } still runs (a reused pid does not count).
export const holderAlive = (owner) => alive(owner.pid) && !(owner.start != null && startStamp(owner.pid) !== owner.start);
export const holder = () => ({ pid: process.pid, start: startStamp(process.pid), since: Date.now(), command: `go-getter ${process.argv.slice(2).join(' ')}` });

function readOwner(lock) {
  try {
    return JSON.parse(readFileSync(path.join(lock, 'owner'), 'utf8'));
  } catch {
    return null;
  }
}

// true when the recorded owner is gone, null when none is readable (the caller applies the age rule).
function ownerDead(lock) {
  const owner = readOwner(lock);
  return owner ? !holderAlive(owner) : null;
}

// Who holds it, for how long and doing what.
function heldBy(lock) {
  const owner = readOwner(lock);
  let since = owner?.since;
  try { since ??= statSync(lock).mtimeMs; } catch { /* just released */ }
  const age = since ? Math.round((Date.now() - since) / 1000) : 0;
  return `another go-getter command holds the lock: pid ${owner?.pid ?? 'unknown'}, held ${age}s, running "${owner?.command ?? 'unknown'}" (${lock})`;
}

// `name` is a second, separate lock: one `reap` and one `warm` at a time, each beside the global lock.
export function lockPath(main, name = 'worktree') {
  return path.resolve(main, git(main, 'rev-parse', '--git-common-dir'), `go-getter-${name}.lock`);
}

// Removes a lock judged dead. The rename is atomic, so of several contenders one wins; the winner checks what it moved, because a
// contender that judged the same dead lock may have replaced it with a live one in between, which is then put back.
function takeOver(lock) {
  const tomb = `${lock}.dead-${process.pid}-${Date.now()}`;
  renameSync(lock, tomb);
  if (ownerDead(tomb) === false) {
    try { renameSync(tomb, lock); return; } catch { /* a third lock took its place: the live holder's work is unguarded; nothing safe is left to do */ }
  }
  rmSync(tomb, { recursive: true, force: true });
}

export function withLock(main, fn, { waitMs = 15000, name } = {}) {
  const lock = lockPath(main, name);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      try {
        writeFileSync(path.join(lock, 'owner'), JSON.stringify(holder()));
      } catch { /* released at once by a racing takeover; the finally below tolerates it */ }
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const dead = ownerDead(lock);
        if (dead === true || (dead === null && Date.now() - statSync(lock).mtimeMs > STALE_MS)) takeOver(lock);
      } catch { /* released or removed by another process */ }
      if (Date.now() > deadline) throw Object.assign(new Error(heldBy(lock)), { code: 'LOCK_HELD', lock });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// Runs `fn` as the only `name` command; `busy` is returned instead when another one still holds it after `waitMs`.
export function single(main, name, fn, { busy, waitMs = 0 } = {}) {
  const lock = lockPath(main, name);
  try {
    return withLock(main, fn, { name, waitMs });
  } catch (err) {
    if (err.code === 'LOCK_HELD' && err.lock === lock) return busy;
    throw err;
  }
}
