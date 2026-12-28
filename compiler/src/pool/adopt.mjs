// Worktrees of the repository that are not pool slots, and the verbs that take them in or remove them: `outside` for `status`, `adopt`
// (a worktree becomes a claimed slot; one outside the pool whose work is merged goes instead) and `remove` (the verb that replaces raw
// `git worktree remove`, with the refusal rules of `release`).
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { clockNow, identity } from '../work/ops.mjs';
import { listWorktrees } from '../worktree.mjs';
import { callerSession, namedSession } from './caller.mjs';
import { poolConfig } from './config.mjs';
import { withLock } from './lock.mjs';
import { commandIn, corruptLease, hasPending, isReleasing, isWarming, makingSlot, readLease, recordSlot, updateLease, writeLease } from './lease.mjs';
import { withReleases } from './project.mjs';
import { squashMerged } from './merged.mjs';
import { resume } from './session.mjs';
import { backup, describeWork, heldByAnother, holdsWork, unsaved } from './slots.mjs';
import { baseRef, operations, poolStatus, slotDir, slotsRoot, whyNotFree } from './state.mjs';
import { git, tryGit } from './git.mjs';

const real = (p) => { try { return realpathSync(p); } catch { return p; } };
const isSlotPath = (main, p) => real(path.dirname(p)) === real(slotsRoot(main)) && /^pool-\d+$/.test(path.basename(p));

// Is everything on `dir`'s HEAD already in the base (by ancestry, or as a squash)?
function mergedInto(main, dir, branch, target) {
  if (tryGit(dir, 'rev-list', '--count', 'HEAD', '--not', target) === '0') return true;
  return Boolean(branch) && squashMerged(main, branch, target);
}

// A HEAD on the base's own line is a fresh worktree as much as a finished one: it is no proof that work was done and merged.
const onBaseLine = (dir, target) => git(dir, 'rev-list', '--first-parent', target).split('\n').includes(git(dir, 'rev-parse', 'HEAD'));

// Refuses to move a detached HEAD onto the existing `branch` when that would leave commits behind or cut an operation off, or when
// another slot holds the branch.
function mayTake(main, dir, slot, branch, baseSha) {
  const holder = poolStatus(main).slots.find((s) => s.slot !== slot && s.lease?.branch === branch);
  if (holder) throw new Error(`branch "${branch}" is held by ${holder.slot}`);
  const elsewhere = listWorktrees(main).find((t) => t.branch === branch && real(t.path) !== dir);
  if (elsewhere) throw new Error(`branch "${branch}" is checked out in ${elsewhere.path}; switch that checkout away first`);
  // Asked before anything moves: an ignored file the branch tracks would stop the switch half way.
  const tracked = new Set(git(dir, 'ls-tree', '-r', '-z', '--name-only', `refs/heads/${branch}`).split('\0'));
  const clash = git(dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard').split('\0').find((f) => f && tracked.has(f));
  if (clash) throw new Error(`switching to ${branch} would write over the ignored file ${clash}; move it first`);
  if (operations(dir).length) throw new Error(`${dir} has an operation in progress; finish it before switching to ${branch}`);
  const left = git(dir, 'rev-list', 'HEAD', '--not', `refs/heads/${branch}`, baseSha, '--remotes');
  if (left) throw new Error(`${left.split('\n').length} commits on the detached HEAD would be left behind by switching to ${branch}; put them on a branch first`);
}

// Every worktree of the repository that is neither the main checkout nor a pool slot.
export function outside(cwd, { config: given } = {}) {
  const trees = listWorktrees(cwd);
  const main = trees[0].path;
  const found = trees.slice(1).filter((t) => !isSlotPath(main, t.path));
  if (!found.length) return [];
  const target = baseRef(main, given ?? poolConfig(main));
  return found.map((t) => {
    if (!existsSync(t.path)) return { path: t.path, branch: t.branch, missing: true };
    const dirty = git(t.path, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).length;
    const ct = Number(tryGit(t.path, 'log', '-1', '--format=%ct') ?? 0);
    return { path: t.path, branch: t.branch, dirty, lastCommitAgeSeconds: ct ? Math.round(clockNow().getTime() / 1000 - ct) : null, merged: mergedInto(main, t.path, t.branch, target) };
  });
}

// Removes a worktree outside the pool. Refuses unsaved or unique work unless forced; `backup` archives it first (and implies force).
export function remove(cwd, target, { force = false, backup: doBackup = false } = {}) {
  const main = listWorktrees(cwd)[0].path;
  const dir = real(path.resolve(cwd, target));
  const tree = listWorktrees(main).find((t) => real(t.path) === dir);
  if (!tree) throw new Error(`"${target}" is not a worktree of this repository`);
  if (tree.main) throw new Error('refusing to remove the main checkout');
  if (isSlotPath(main, tree.path)) throw new Error(`${path.basename(dir)} is a pool slot; use "go-getter pool release ${path.basename(dir)}"`);
  const config = poolConfig(main);
  return withLock(main, () => {
    const baseSha = git(main, 'rev-parse', `${baseRef(main, config)}^{commit}`);
    const found = existsSync(dir) ? unsaved(dir, baseSha) : { dirty: [], unpushed: [] };
    const lost = holdsWork(found);
    if (lost && !force && !doBackup) throw new Error(`${dir} holds work that exists nowhere else (${describeWork(found)}); commit and push it, or use --backup or --force`);
    const saved = lost && doBackup ? backup(main, path.basename(dir), dir, baseSha, found) : null;
    git(main, 'worktree', 'remove', '--force', dir);
    if (tree.branch) tryGit(main, 'branch', '-d', tree.branch);
    return { path: dir, branch: tree.branch, backup: saved };
  });
}

// Takes a worktree of the repository into the pool. A pool slot with no lease is always claimed as it is, never reset and its branch
// never deleted (another tool's claim has no lease here). A worktree elsewhere moves into a cold slot, or is removed when its work is
// all in the base. A detached worktree with commits of its own needs `branch` to name them, or an explicit `session` for a pool slot to
// take it unnamed. `free` claims nothing: it records a detached, clean slot with nothing outside the base as the pool's.
export function adopt(cwd, target, { branch, session: given, free = false } = {}) {
  const named = namedSession(given);
  const session = callerSession(given);
  if (free && (branch || given)) throw new Error('pool adopt: --free records an unclaimed slot; give it no --branch or --session');
  const main = listWorktrees(cwd)[0].path;
  const config = poolConfig(main);
  const dir = real(/^pool-\d+$/.test(target) ? slotDir(main, target) : path.resolve(cwd, target));
  const tree = listWorktrees(main).find((t) => real(t.path) === dir);
  if (!tree || tree.main) throw new Error(`"${target}" is not an adoptable worktree of this repository`);
  const done = withLock(main, () => {
    const targetRef = baseRef(main, config);
    const baseSha = git(main, 'rev-parse', `${targetRef}^{commit}`);
    const name = tree.branch ?? branch ?? null;
    const inSlot = isSlotPath(main, dir);
    if (inSlot && isWarming(main, path.basename(dir))) throw new Error(`${path.basename(dir)} is warming; adopt it when the warm command has ended`);
    if (inSlot && isReleasing(main, path.basename(dir))) throw new Error(`${path.basename(dir)} is releasing; adopt it when its release command has ended`);
    if (free) {
      const slot = path.basename(dir);
      if (!inSlot) throw new Error(`pool adopt --free takes a pool slot, not ${dir}`);
      if (readLease(main, slot) || corruptLease(main, slot) || hasPending(main, slot)) throw new Error(`${slot} holds a lease; use release or doctor`);
      if (tree.branch) throw new Error(`${slot} is on branch ${tree.branch}; adopt it without --free`);
      const why = whyNotFree(dir, config, baseSha);
      if (why) throw new Error(`${slot} cannot be recorded as free: ${why.reason}${why.files ? ` (${why.files.join(', ')})` : ''}; adopt it without --free`);
      recordSlot(main, slot, dir);
      return { action: 'recorded-free', slot, path: dir, branch: null };
    }
    const existing = !tree.branch && branch && tryGit(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    if (existing && !new RegExp(config.branchPattern).test(branch)) throw new Error(`branch "${branch}" does not match the pool's branch pattern ${config.branchPattern}`);
    const held = inSlot ? readLease(main, path.basename(dir)) : null;
    // A detached claimed slot goes back to the branch it is asked for; the claim stays its owner's.
    if (held && existing && (!held.branch || held.branch === branch)) {
      const slot = path.basename(dir);
      if (commandIn(main, slot)) throw new Error(`${slot} is ${commandIn(main, slot)}; adopt it when that command has ended`);
      if (heldByAnother(main, held, session)) throw new Error(`${slot} is held by another session that is alive (session ${held.session}); it switches the slot itself`);
      mayTake(main, dir, slot, branch, baseSha);
      git(dir, 'switch', '-q', '--no-overwrite-ignore', branch);
      updateLease(main, slot, { branch, tip: git(dir, 'rev-parse', 'HEAD'), heartbeatAt: clockNow().toISOString() });
      if (session) resume(main, session);
      return { action: 'switched', slot, path: dir, branch };
    }
    const done = mergedInto(main, dir, tree.branch, targetRef);
    if (!inSlot && done && !onBaseLine(dir, targetRef) && !holdsWork(unsaved(dir, baseSha))) {
      git(main, 'worktree', 'remove', '--force', dir);
      if (tree.branch) tryGit(main, 'branch', '-d', tree.branch);
      return { action: 'removed', path: dir, reason: 'its work is in the base' };
    }
    // A slot detached on commits the base already holds has nothing to name: it is claimed unnamed.
    if (!name && !(inSlot && (done || given))) throw new Error(`${dir} is detached ${done ? 'with nothing that shows it is finished' : 'with work of its own'}; give it a name with --branch <name>${done ? ', or remove it with "go-getter pool remove"' : ''}`);
    if (existing && !held) mayTake(main, dir, inSlot ? path.basename(dir) : null, branch, baseSha);
    if (name && !new RegExp(config.branchPattern).test(name)) throw new Error(`branch "${name}" does not match the pool's branch pattern ${config.branchPattern}`);
    let slot;
    let slotPath;
    if (inSlot) {
      slot = path.basename(dir);
      slotPath = dir;
      if (readLease(main, slot)) throw new Error(`${slot} already holds a lease`);
    } else {
      const cold = poolStatus(main).slots.find((s) => s.state === 'cold' && !s.releasing);
      if (!cold) throw new Error('the pool has no cold slot to move this worktree into; release one first');
      mkdirSync(slotsRoot(main), { recursive: true }); // a pool with no slot made yet has none
      makingSlot(main, cold.slot, cold.dir, () => git(main, 'worktree', 'move', dir, cold.dir));
      slot = cold.slot;
      slotPath = cold.dir;
    }
    if (name && !tree.branch) git(slotPath, 'switch', '-q', ...(existing ? ['--no-overwrite-ignore', name] : ['-c', name]));
    let worker = null;
    let workerKind = null;
    try { ({ id: worker, kind: workerKind } = identity(slotPath)); } catch { /* no identity */ }
    const claimedAt = clockNow().toISOString();
    const record = { branch: name, claimedAt, epoch: Math.floor(Date.parse(claimedAt) / 1000), heartbeatAt: claimedAt, base: git(slotPath, 'merge-base', 'HEAD', baseSha), tip: git(slotPath, 'rev-parse', 'HEAD'), session, worker, workerKind,
      // Adopting is not working in the slot: under the host's id alone the claim is recorded as a tool call's, which frees nothing.
      ...(session && !named && { sessionFrom: 'call' }) };
    writeLease(main, slot, record);
    if (session) resume(main, session); // the session is back: a failed end of it is not retried
    return { action: 'adopted', slot, path: slotPath, branch: name };
  });
  if (done.action === 'adopted') withReleases(main, config, (releases) => releases.claim(done.slot, readLease(main, done.slot)));
  return done;
}
