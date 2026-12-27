// A lease whose slot directory is gone (rows 35, 52, 55 of the TB-G0 parity matrix): dropped when nothing is lost, that is when its
// branch no longer exists or every commit of it is on a remote. A lease whose branch holds unpushed commits stays, with the reason.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cleanGitEnv } from '../git-env.mjs';
import { poolConfig } from './config.mjs';
import { dropLease, forgetSlot, readLease, recordedSlots } from './lease.mjs';
import { slotDir, slotName, slotNumbers } from './state.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) }).trim();
const tryGit = (cwd, ...args) => { try { return git(cwd, ...args); } catch { return null; } };

// Why the lease of `slot` can go, or null (no lease, directory present, or work that exists nowhere else). No lock: callers hold it.
export function goneReason(main, slot) {
  const lease = readLease(main, slot);
  if (!lease || existsSync(slotDir(main, slot))) return null;
  if (!lease.branch || !tryGit(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${lease.branch}`)) return 'the lease points at no directory and no branch';
  const unpushed = tryGit(main, 'rev-list', '--count', `refs/heads/${lease.branch}`, '--not', '--remotes');
  return unpushed === '0' ? `the slot directory is gone and ${lease.branch} is pushed` : null;
}

// The record goes with the directory: whatever appears there later was not made by the pool. No lock: callers hold it.
export function forgetGoneSlots(main) {
  for (const slot of recordedSlots(main)) if (!existsSync(slotDir(main, slot))) forgetSlot(main, slot);
}

export function dropGoneLeases(main, { dryRun = false } = {}) {
  const out = [];
  for (const n of slotNumbers(main, poolConfig(main))) {
    const slot = slotName(n);
    const reason = goneReason(main, slot);
    if (!reason) continue;
    out.push({ slot, reason });
    if (!dryRun) dropLease(main, slot);
  }
  if (!dryRun) forgetGoneSlots(main);
  return out;
}
