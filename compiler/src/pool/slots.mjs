// Pool slots: `<main>-wt/pool-NN` (the sibling location of decision 0041). A slot is cold (no directory), free (detached on the base,
// clean, no lease), claimed (a lease) or unmanaged (anything else, with a reason). WP3 refines the free test and the reasons.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanGitEnv } from '../git-env.mjs';
import { claimSettings, clockNow, identity } from '../work/ops.mjs';
import { readRecord, updateRecord } from '../work/ledger.mjs';
import { endRun } from '../runs/record.mjs';
import { claimExpired } from '../work/scope-gate.mjs';
import { fetchOrigin } from '../worktree.mjs';
import { withLock } from './lock.mjs';
import { backupDir, dropLease, ensurePoolRoot, readLease, writeLease } from './lease.mjs';
import { baseRef, mainCheckout, poolStatus, slotDir, slotsRoot } from './state.mjs';
import { reap } from './reap.mjs';
import { poolConfig } from './config.mjs';
import { dropGoneLeases } from './gone.mjs';

const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) }).trim();
// Untrimmed: `status --porcelain` lines start with a space that trimming would eat, shifting every path by one.
const runRaw = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) });
const tryRun = (cwd, ...args) => { try { return run(cwd, ...args); } catch { return null; } };
export { slotName, slotsRoot, slotDir, mainCheckout, baseRef, poolStatus } from './state.mjs';

// Claims the lowest usable slot for `branch` (named), `session` (unnamed) or both (named, and owned by the session so a session end finds it).
export function acquire(cwd, { branch, session } = {}) {
  if (!branch && !session) throw new Error('pool acquire: give --branch <name> or --session <id> (both name the slot for the session)');
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  if (branch && !new RegExp(config.branchPattern).test(branch)) throw new Error(`branch "${branch}" does not match the pool's branch pattern ${config.branchPattern}`);
  fetchOrigin(main); // outside the lock: the network is never called while holding it
  const attempt = () => withLock(main, () => {
    dropGoneLeases(main); // a vanished slot's lease must not block its own branch or a free slot
    run(main, 'worktree', 'prune'); // a registered worktree whose directory is gone would make `worktree add` refuse
    const status = poolStatus(main);
    // The session's own claim is returned again (a session holds one slot; the branch of its own claim is not "already exists").
    const own = status.slots.find((s) => s.state === 'claimed' && ((session && s.lease.session === session && (!branch || s.branch === branch))));
    if (own) return { slot: own.slot, path: own.dir, ...own.lease };
    // A branch a slot still holds is refused; one left behind by a released slot is resumed (release never deletes branches).
    const exists = branch && tryRun(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    if (exists && status.slots.some((s) => s.branch === branch)) throw new Error(`branch "${branch}" already exists; release or reuse its slot`);
    const target = status.slots.find((s) => s.state === 'cold' || s.state === 'free');
    if (!target) throw Object.assign(new Error(`the pool is full: ${status.counts.claimed} of ${config.size} slots are claimed${status.counts.unmanaged ? ` and ${status.counts.unmanaged} are unmanaged (run "go-getter pool status")` : ''}`), { poolFull: true });
    const ref = baseRef(main, config);
    const baseSha = run(main, 'rev-parse', `${ref}^{commit}`);
    ensurePoolRoot(main);
    mkdirSync(slotsRoot(main), { recursive: true });
    if (target.state === 'cold') run(main, 'worktree', 'add', '--detach', target.dir, baseSha);
    else run(target.dir, 'checkout', '-q', '--detach', baseSha);
    if (branch) run(target.dir, 'switch', '-q', ...(exists ? [branch] : ['-c', branch, baseSha]));
    let worker = null;
    let workerKind = null;
    try { ({ id: worker, kind: workerKind } = identity(target.dir)); } catch { /* no identity: the lease records none */ }
    const claimedAt = clockNow().toISOString();
    const record = { branch: branch ?? null, claimedAt, heartbeatAt: claimedAt, base: baseSha, session: session ?? null, worker, workerKind };
    writeLease(main, target.slot, record);
    return { slot: target.slot, path: target.dir, ...record };
  });
  try {
    return attempt();
  } catch (err) {
    if (!err.poolFull) throw err;
    // Full: slots whose work is merged are freed first (outside the lock: reap decides with `gh` and takes the lock itself), then once more.
    try { reap(main, { onlyMerged: true }); } catch { /* best effort: the refusal below stands */ }
    return attempt();
  }
}

// Work in a slot that exists nowhere else: uncommitted changes, or commits neither in the base nor on any remote branch.
export function unsaved(dir, baseSha) {
  const dirty = runRaw(dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean);
  const unpushed = run(dir, 'rev-list', 'HEAD', '--not', baseSha, '--remotes').split('\n').filter(Boolean);
  return { dirty, unpushed };
}

// Writes what would be lost to <main>/.go-getter/pool/backup/<slot>-<stamp>/: every changed or untracked file at its path, a patch of
// the tracked changes, and a bundle of the unpushed commits. Returns the directory.
export function backup(main, slot, dir, baseSha, { dirty, unpushed }) {
  const out = path.join(backupDir(main), `${slot}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(path.join(out, 'files'), { recursive: true });
  for (const line of dirty) {
    const file = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
    const from = path.join(dir, file);
    if (existsSync(from)) cpSync(from, path.join(out, 'files', file), { recursive: true });
  }
  const patch = tryRun(dir, 'diff', '--binary', 'HEAD');
  if (patch) writeFileSync(path.join(out, 'work.patch'), `${patch}\n`);
  if (unpushed.length) run(dir, 'bundle', 'create', path.join(out, 'commits.bundle'), 'HEAD', '--not', baseSha);
  return out;
}

// The work claims recorded from a slot's worktree, as the slot is freed: [{ unit, expires, released }]. One whose lease has lapsed (the
// heartbeat's test: past `expires` plus the clock margin) is dropped from the local record, so it cannot gate the slot's next user; the
// ledger already reads it as expired, so nothing is pushed. A live claim is the worker's to release (`go-getter work release`): it is kept.
export function releaseClaims(main, dir, { now = clockNow() } = {}) {
  const from = (c) => c.worktree === dir;
  if (!Object.values(readRecord(main).claims ?? {}).some(from)) return [];
  const { skewMs } = claimSettings(main);
  const out = [];
  updateRecord(main, (r) => {
    for (const [unit, c] of Object.entries(r.claims)) {
      if (!from(c)) continue;
      const released = claimExpired(c, { now, skewMs });
      out.push({ unit, expires: c.expires ?? null, released });
      if (released) delete r.claims[unit];
    }
  });
  return out;
}

// What `release`, `reap` and a session end say of the claims made from a slot they freed: an expired one is released with it, a live
// one stays and still gates the slot's next user.
export function claimsNote(claims) {
  if (!claims?.length) return '';
  return `; claims from it: ${claims.map((c) => `${c.unit} (${c.released ? 'lease expired, released' : `live until ${c.expires}, kept; release it with go-getter work release ${c.unit}`})`).join(', ')}`;
}

// Frees a slot whose work is saved or finished: detaches it at the base and drops the lease. The branch is the user's: it is deleted only
// when the caller has proved it merged (`merged`, by `reap`), never by `release` or a session end. No lock here: callers hold it.
// Returns the work claims made from the slot (see `releaseClaims`).
export function free(main, slot, lease, baseSha, { merged = false } = {}) {
  const dir = slotDir(main, slot);
  const claims = releaseClaims(main, dir);
  if (existsSync(dir)) {
    // The run is keyed to the folder, so it goes with the slot's work. An unwritable run store does not keep the slot claimed.
    try { endRun(dir, { reason: 'slot released' }); } catch { /* the branch rule of plan run still covers it */ }
    run(dir, 'reset', '-q', '--hard');
    run(dir, 'clean', '-qfd');
    run(dir, 'checkout', '-q', '--detach', baseSha);
  }
  if (merged && lease.branch) tryRun(main, 'branch', '-D', lease.branch);
  dropLease(main, slot);
  return claims;
}

// Frees a claimed slot: refuses unsaved or unique work unless forced; `backup` archives it first (and implies force).
export function release(cwd, target, { force = false, backup: doBackup = false, expect } = {}) {
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  const slot = path.basename(target);
  if (!/^pool-\d+$/.test(slot)) throw new Error(`"${target}" is not a pool slot`);
  return withLock(main, () => {
    const lease = readLease(main, slot);
    const dir = slotDir(main, slot);
    const ref = baseRef(main, config);
    const baseSha = run(main, 'rev-parse', `${ref}^{commit}`);
    const head = existsSync(dir) ? tryRun(dir, 'branch', '--show-current') || null : null;
    const holds = lease ? lease.branch ?? null : head;
    // --expect <branch|-> names what the caller believes the slot holds (`-` for an unnamed slot); a mismatch refuses, --force included.
    if (expect !== undefined && (expect === '-' ? null : expect) !== holds) throw new Error(`${slot} expects ${expect === '-' ? 'an unnamed slot' : expect} but holds ${holds ?? 'no branch'}; not released`);
    if (!lease) {
      // Lost lease (row 40): say what the slot holds; free it only when that loses nothing.
      if (!existsSync(dir)) throw new Error(`${slot} holds no lease and has no directory`);
      const found = unsaved(dir, baseSha);
      const lost = found.dirty.length + found.unpushed.length > 0;
      if (lost && !force && !doBackup) throw new Error(`${slot} holds no lease; HEAD is ${head ?? 'detached'} with ${found.dirty.length} changed files and ${found.unpushed.length} unpushed commits; commit and push it, or use --backup or --force`);
      const saved = lost && doBackup ? backup(main, slot, dir, baseSha, found) : null;
      const claims = free(main, slot, {}, baseSha);
      return { slot, path: dir, branch: head, backup: saved, lostLease: true, claims };
    }
    const found = existsSync(dir) ? unsaved(dir, lease.base ?? baseSha) : { dirty: [], unpushed: [] };
    const lost = found.dirty.length + found.unpushed.length > 0;
    let saved = null;
    if (lost && !force && !doBackup) throw new Error(`${slot} holds work that exists nowhere else (${found.dirty.length} changed files, ${found.unpushed.length} unpushed commits); commit and push it, or use --backup or --force`);
    if (lost && doBackup) saved = backup(main, slot, dir, lease.base ?? baseSha, found);
    const claims = free(main, slot, lease, baseSha);
    return { slot, path: dir, branch: lease.branch ?? null, backup: saved, claims };
  });
}
