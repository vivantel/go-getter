// A lease is the record that a slot is claimed: <main checkout>/.go-getter/pool/leases/pool-NN.json, JSON with a `version`.
// Written `pending` (pool-NN.pending.json) and then `held` by rename, so a crash leaves nothing or a pending record `doctor` finishes.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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
function gitDirOf(dir) {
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
    if (!existsSync(dir)) forgetSlot(main, slot);
    else if (!/fatal: '.*' already exists/.test(String(err.stderr))) recordSlot(main, slot, dir);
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

export const dropLease = (main, slot) => rmSync(held(main, slot), { force: true });

// Changes fields of a held lease in place (tmp file and rename, so a reader never sees half a record); false when there is no lease.
export function updateLease(main, slot, patch) {
  const current = readLease(main, slot);
  if (!current) return false;
  const tmp = `${held(main, slot)}.upd-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...current, ...patch }, null, 2));
  renameSync(tmp, held(main, slot));
  return true;
}
