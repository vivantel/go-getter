// A lease is the record that a slot is claimed: <main checkout>/.go-getter/pool/leases/pool-NN.json, JSON with a `version`.
// Written `pending` (pool-NN.pending.json) and then `held` by rename, so a crash leaves nothing or a pending record `doctor` finishes.
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { holder, holderAlive } from './lock.mjs';

export const LEASE_VERSION = 1;
export const poolRoot = (main) => path.join(main, '.go-getter', 'pool');
export const leaseDir = (main) => path.join(poolRoot(main), 'leases');
export const backupDir = (main) => path.join(poolRoot(main), 'backup');

// The pool directory ignores itself, so it never shows in `git status` whatever the project's ignore rules say.
export function ensurePoolRoot(main) {
  mkdirSync(leaseDir(main), { recursive: true });
  const ignore = path.join(poolRoot(main), '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}

const held = (main, slot) => path.join(leaseDir(main), `${slot}.json`);
const pending = (main, slot) => path.join(leaseDir(main), `${slot}.pending.json`);

export function readLease(main, slot) {
  try {
    const lease = JSON.parse(readFileSync(held(main, slot), 'utf8'));
    return typeof lease?.claimedAt === 'string' ? lease : null;
  } catch {
    return null;
  }
}

// A lease file that cannot be read as a lease: the slot may be someone's, so it is never free.
export const corruptLease = (main, slot) => existsSync(held(main, slot)) && !readLease(main, slot);

export const hasPending = (main, slot) => existsSync(pending(main, slot));
export const pendingSlots = (main) => (existsSync(leaseDir(main)) ? readdirSync(leaseDir(main)).filter((f) => f.endsWith('.pending.json')).map((f) => f.replace('.pending.json', '')) : []);

// The pool's record that it made a slot, written before the directory is made: only a recorded slot is ever free. Another pool manager
// may use the same directory names, and may remove a slot and make it again, so a worktree also carries a marker in its git dir, which
// goes with the worktree. The record by name speaks only for a directory with no `.git`. A slot holding a go-getter lease file is the
// pool's too.
const recordDir = (main) => path.join(poolRoot(main), 'slots');
const record = (main, slot) => path.join(recordDir(main), slot);
export function gitDirOf(dir) {
  const dot = path.join(dir, '.git');
  if (!existsSync(dot)) return null;
  try { return path.resolve(dir, readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim()); } catch { return dot; }
}
const marker = (gitDir) => path.join(gitDir, 'go-getter-pool');
export function isRecorded(main, slot, dir) {
  if (existsSync(held(main, slot)) || existsSync(pending(main, slot))) return true;
  const gitDir = gitDirOf(dir);
  return existsSync(gitDir ? marker(gitDir) : record(main, slot));
}
export const recordedSlots = (main) => (existsSync(recordDir(main)) ? readdirSync(recordDir(main)) : []);
export function recordSlot(main, slot, dir) {
  ensurePoolRoot(main);
  mkdirSync(recordDir(main), { recursive: true });
  writeFileSync(record(main, slot), '');
  const gitDir = gitDirOf(dir);
  if (gitDir && existsSync(gitDir)) writeFileSync(marker(gitDir), '');
}
export const forgetSlot = (main, slot) => rmSync(record(main, slot), { force: true });
// Records `slot`, runs `make` to create `dir`, then marks it. A failure that leaves the directory (a failing post-checkout hook) keeps
// the slot recorded, unless git says something else was there first.
export function makingSlot(main, slot, dir, make) {
  recordSlot(main, slot, dir);
  try {
    make();
  } catch (err) {
    if (!existsSync(dir) || /fatal: '.*' already exists/.test(String(err.stderr))) forgetSlot(main, slot);
    else recordSlot(main, slot, dir);
    throw err;
  }
  recordSlot(main, slot, dir);
}

export function writeLease(main, slot, record, { env = process.env } = {}) {
  ensurePoolRoot(main);
  writeFileSync(pending(main, slot), JSON.stringify({ version: LEASE_VERSION, ...record, state: 'pending' }, null, 2));
  if (env.GO_GETTER_TEST_MODE === '1' && env.GO_GETTER_POOL_CRASH === 'after-pending') process.exit(99);
  const tmp = `${held(main, slot)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: LEASE_VERSION, ...record, state: 'held' }, null, 2));
  renameSync(tmp, held(main, slot));
  rmSync(pending(main, slot), { force: true });
}

export function dropLease(main, slot) {
  const branch = readLease(main, slot)?.branch;
  if (branch) {
    mkdirSync(releasedDir(main), { recursive: true });
    writeFileSync(path.join(releasedDir(main), encodeURIComponent(branch)), '');
  }
  rmSync(held(main, slot), { force: true });
  clearEndFailed(main, slot);
}

// Branches whose lease was dropped, so `doctor` can list those that are merged and left behind.
const releasedDir = (main) => path.join(poolRoot(main), 'released');
export const releasedBranches = (main) => (existsSync(releasedDir(main)) ? readdirSync(releasedDir(main)).map(decodeURIComponent) : []);
export const forgetReleased = (main, branch) => rmSync(path.join(releasedDir(main), encodeURIComponent(branch)), { force: true });

// A session end that failed, kept beside the lease (never inside it: it is written without the lock) for `reap` to retry.
const endFailedDir = (main) => path.join(poolRoot(main), 'end-failed');
const endFailed = (main, slot) => path.join(endFailedDir(main), slot);
export function markEndFailed(main, slot, record) {
  mkdirSync(endFailedDir(main), { recursive: true });
  writeFileSync(endFailed(main, slot), JSON.stringify(record));
}
export function readEndFailed(main, slot) {
  try {
    return JSON.parse(readFileSync(endFailed(main, slot), 'utf8'));
  } catch {
    return null;
  }
}
export const endFailedSlots = (main) => (existsSync(endFailedDir(main)) ? readdirSync(endFailedDir(main)) : []);
export const clearEndFailed = (main, slot) => rmSync(endFailed(main, slot), { force: true });

// A slot whose warm command runs, outside the global lock: it is not handed out meanwhile. A marker whose process is gone says nothing.
const warmingFile = (main, slot) => path.join(poolRoot(main), 'warming', slot);
export function markWarming(main, slot) {
  mkdirSync(path.dirname(warmingFile(main, slot)), { recursive: true });
  writeFileSync(warmingFile(main, slot), JSON.stringify(holder()));
}
export const clearWarming = (main, slot) => rmSync(warmingFile(main, slot), { force: true });
export function isWarming(main, slot) {
  try {
    return holderAlive(JSON.parse(readFileSync(warmingFile(main, slot), 'utf8')));
  } catch {
    return false;
  }
}

// A slot whose release command runs: not handed out until it returns or times out. Held by the go-getter that runs it and, should that
// one be killed, by the command's shell for at most its time limit.
const releasingFile = (main, slot) => path.join(poolRoot(main), 'releasing', slot);
export const releasingPidFile = (main, slot) => `${releasingFile(main, slot)}.pid`;
export function markReleasing(main, slot, limitMs) {
  mkdirSync(path.dirname(releasingFile(main, slot)), { recursive: true });
  rmSync(releasingPidFile(main, slot), { force: true });
  writeFileSync(releasingFile(main, slot), JSON.stringify({ ...holder(), limitMs }));
}
export function clearReleasing(main, slot) {
  rmSync(releasingFile(main, slot), { force: true });
  rmSync(releasingPidFile(main, slot), { force: true });
}
export function isReleasing(main, slot) {
  try {
    const owner = JSON.parse(readFileSync(releasingFile(main, slot), 'utf8'));
    if (holderAlive(owner)) return true;
    const pid = Number(readFileSync(releasingPidFile(main, slot), 'utf8'));
    return pid > 0 && Date.now() - owner.since < owner.limitMs && holderAlive({ pid });
  } catch {
    return false;
  }
}

// A warm command that has not succeeded in a slot: `due` (not run, or cut off) or `failed`.
const warmMarkFile = (main, slot) => path.join(poolRoot(main), 'warm-pending', slot);
export function setWarmMark(main, slot, mark) {
  mkdirSync(path.dirname(warmMarkFile(main, slot)), { recursive: true });
  writeFileSync(warmMarkFile(main, slot), mark);
}
export function readWarmMark(main, slot) {
  try {
    return readFileSync(warmMarkFile(main, slot), 'utf8');
  } catch {
    return null;
  }
}
export const clearWarmMark = (main, slot) => rmSync(warmMarkFile(main, slot), { force: true });

// Opens a background log for appending; one past 1 MiB is kept as `<name>.1`, replacing the one before.
export function openLog(main, name) {
  ensurePoolRoot(main);
  const file = path.join(poolRoot(main), name);
  if (existsSync(file) && statSync(file).size > 1024 * 1024) renameSync(file, `${file}.1`);
  return openSync(file, 'a');
}

// Changes fields of a held lease in place (tmp file and rename, so a reader never sees half a record); false when there is no lease.
export function updateLease(main, slot, patch) {
  const current = readLease(main, slot);
  if (!current) return false;
  const tmp = `${held(main, slot)}.upd-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...current, ...patch }, null, 2));
  renameSync(tmp, held(main, slot));
  return true;
}
