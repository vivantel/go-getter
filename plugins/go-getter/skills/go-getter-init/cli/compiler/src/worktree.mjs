// `go-getter worktree new|list|clean` (plan 5.2): parallel-task isolation as chosen in the orchestration pack's
// isolation, location and concurrency decisions (decision 0028). Defaults to the recommended answers when the pack is not adopted.
import { cleanGitEnv, defaultBranch as remoteDefaultBranch } from './git-env.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readArtifacts } from './artifacts.mjs';
import { withLock } from './pool/lock.mjs';
import { callerSession, namedSession } from './pool/caller.mjs';
import { isLanded, prMerged, squashMerged } from './pool/merged.mjs';
import { poolConfig } from './pool/config.mjs';
import { acquire, describeWork, holdsWork, release as releaseSlot, tipNow, unsaved } from './pool/slots.mjs';
import { baseRef, poolStatus } from './pool/state.mjs';
import { updateLease } from './pool/lease.mjs';
import { reap } from './pool/reap.mjs';
import { resume } from './pool/session.mjs';
import { clockNow, identity } from './work/ops.mjs';
import { git, tryGit } from './pool/git.mjs';


// Brings origin's branches up to date (and drops the ones deleted there) so a new branch starts from the current default
// branch and `clean` sees merged branches as gone. 'none' without an origin; 'failed' offline: the caller carries on with what is known.
export function fetchOrigin(main) {
  if (tryGit(main, 'remote', 'get-url', 'origin') === null) return 'none';
  try {
    execFileSync('git', ['fetch', '-q', '--prune', 'origin'], { cwd: main, stdio: 'ignore', timeout: 30000, env: cleanGitEnv(process.env) });
    return 'ok';
  } catch {
    console.error('worktree: could not fetch origin; using what is known');
    return 'failed';
  }
}

export function worktreeConfig(project) {
  const data = Object.assign(
    {},
    ...readArtifacts(project, ['decisions'])
      .filter((d) => d.data.status === 'active' && String(d.data['go-getter']?.['generated-by'] ?? '').startsWith('orchestration@'))
      .map((d) => d.data['go-getter']),
  );
  return { isolation: data.isolation ?? 'worktree', location: data['worktree-location'] ?? 'sibling', max: Number(data['max-concurrent'] ?? 5), maxAnswered: data['max-concurrent'] != null };
}

// [{path, branch|null, head, main, prunable}] from `git worktree list --porcelain`; the first entry is the main working tree.
export function listWorktrees(cwd) {
  return git(cwd, 'worktree', 'list', '--porcelain')
    .split('\n\n')
    .filter(Boolean)
    .map((block, i) => {
      const field = (name) => new RegExp(`^${name} (.*)$`, 'm').exec(block)?.[1] ?? null;
      return { path: field('worktree'), branch: field('branch')?.replace(/^refs\/heads\//, '') ?? null, head: field('HEAD'), main: i === 0, prunable: /^prunable\b/m.test(block) };
    });
}

function defaultBranch(main) {
  const remote = remoteDefaultBranch(main);
  if (remote.known) return `origin/${remote.name}`;
  return ['main', 'master'].find((b) => tryGit(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`)) ?? 'HEAD';
}

// The directory holding a project's worktrees under the chosen location, or null when the host agent decides.
export function worktreeRoot(main, location) {
  if (location === 'sibling') return path.join(path.dirname(main), `${path.basename(main)}-wt`);
  if (location === 'in-repo') return path.join(main, '.worktrees');
  return null;
}

// Where a task's worktree goes under the chosen location, or null when the host agent decides.
export function worktreeDir(main, location, slug) {
  const root = worktreeRoot(main, location);
  return root && path.join(root, slug);
}

// Marks the refusal at the concurrency limit, so a caller can clean and retry once.
export const WORKTREE_LIMIT = 'WORKTREE_LIMIT';
// Marks the refusal of a claimed slot that holds unsaved work.
export const WORKTREE_CLAIMED = 'WORKTREE_CLAIMED';

// Pool mode (isolation `worktree-pool`): `new` is `pool acquire`, `clean` is `pool reap`, `list` shows slots. Off, nothing changes.
export function poolMode(main) {
  try {
    return poolConfig(main).enabled;
  } catch {
    return false;
  }
}

// Hands the claimed slot holding `name` back to the caller, or null when no slot holds it. The caller holds the lock.
function resumeSlot(main, slug, name, session) {
  const held = poolStatus(main).slots.find((s) => s.state === 'claimed' && s.branch === name);
  if (!held) return null;
  // One owner: a live slot that names a session is handed to that session only, and a slot that names none is not handed to a caller
  // that has one, however the session was recorded. With no id on either side there is nothing to compare.
  const caller = callerSession(session);
  const owner = held.lease.session;
  // A session that followed the owner on a clear (pool/clear.mjs) may take the claim over; unsaved work is refused below all the same.
  const heir = Boolean(caller && held.lease.heirs?.includes(caller));
  const over = held.owner.state !== 'live' || Boolean(held.lease.ended) || heir;
  const same = Boolean(caller && caller === owner);
  // A session recorded from a tool call may be a bystander's: it does not shut out a caller with no id.
  const byCall = held.lease.sessionFrom === 'call';
  if (!over && !same && (caller || (owner && !byCall))) {
    throw Object.assign(new Error(`${held.slot} already holds ${name} for another session that is alive (${owner ? `session ${owner}` : 'no session id recorded'}, ${held.dir}); only that session resumes it; take another branch, or stop and ask the owner to release it (go-getter pool release ${held.slot} --expect ${name}). It can be taken over once that session has been silent past its lease`), { code: WORKTREE_CLAIMED });
  }
  // A slot holding work that exists nowhere else is not handed to a second caller (plan step S9): name it, so the caller takes another
  // branch, continues in it if it is theirs, or stops as `owner`. A clean one is reused as before. A caller that names the owning session
  // itself is no second caller; the host's id is not enough, since sibling agents share it.
  const base = tryGit(main, 'rev-parse', `${baseRef(main, poolConfig(main))}^{commit}`);
  const found = base ? unsaved(held.dir, base) : { dirty: [], unpushed: [] };
  if (holdsWork(found) && !(same && namedSession(session) && !byCall)) {
    const what = [found.dirty.length && `${found.dirty.length} changed file${found.dirty.length === 1 ? '' : 's'}`, found.unpushed.length && `${found.unpushed.length} unpushed commit${found.unpushed.length === 1 ? '' : 's'}`, ...(found.operations ?? []).map((o) => `a ${o.op} in progress`)].filter(Boolean).join(' and ');
    throw Object.assign(new Error(`${held.slot} already holds ${name} with ${what} (${held.dir}); continue there if the work is yours, take another branch, or stop and ask the owner`), { code: WORKTREE_CLAIMED });
  }
  // Every resume is a sign of life, or a reap could free the slot before the caller's first tool call. A takeover replaces the owner:
  // the old session no longer holds it, even when the caller has no id to record.
  let worker = {};
  if (over || (caller && caller !== owner)) {
    try {
      const { id, kind } = identity(held.dir);
      worker = { worker: id, workerKind: kind };
    } catch {
      worker = { worker: null, workerKind: null };
    }
  }
  updateLease(main, held.slot, { heartbeatAt: clockNow().toISOString(), ended: undefined, cleared: undefined, heirs: undefined, ...tipNow(held.dir), ...((caller || over) && { session: caller, sessionFrom: undefined }), ...worker });
  return { path: held.dir, branch: name, slot: held.slot, existing: true };
}

function newPoolWorktree(main, slug, branch, from, session) {
  if (from) throw new Error('pool slots start from the pool base; --from is not available in pool mode');
  const name = branch ?? `feat/${slug}`;
  const caller = callerSession(session) ?? undefined;
  if (caller) resume(main, caller); // the session is back: a failed end of it is not retried
  // Check, re-check and takeover under one lock, so two callers cannot both resume a slot and a reap or release cannot come between.
  const resumed = withLock(main, () => resumeSlot(main, slug, name, session));
  if (resumed) return resumed;
  let got;
  try {
    got = acquire(main, { branch: name, session });
  } catch (err) {
    if (/pool is full/.test(err.message)) throw Object.assign(new Error(`${err.message} (run "go-getter worktree clean" or finish a task)`), { code: WORKTREE_LIMIT });
    throw err;
  }
  updateLease(main, got.slot, { description: slug });
  return { path: got.path, branch: name, slot: got.slot };
}

export function newWorktree(cwd, slug, { branch, from, session } = {}) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug ?? '')) throw new Error('slug must be lowercase words joined by hyphens');
  const main = listWorktrees(cwd)[0].path;
  if (poolMode(main)) return newPoolWorktree(main, slug, branch, from, session);
  if (!from) fetchOrigin(main);
  return withLock(main, () => {
    const trees = listWorktrees(cwd);
    const config = worktreeConfig(main);
    if (config.isolation !== 'worktree') throw new Error(`isolation is "${config.isolation}"; this project does not use worktrees`);
    if (config.location === 'host-default') throw new Error('worktree location is the host default; let the host agent create the worktree');
    const dir = worktreeDir(main, config.location, slug);
    const name = branch ?? `feat/${slug}`;
    // A resumed task: its slug's directory already holds a worktree on this branch. Hand that one back; it is not a new
    // worktree, so the limit does not apply.
    if (trees.some((t) => !t.main && t.path === dir && t.branch === name)) return { path: dir, branch: name, existing: true };
    if (trees.length - 1 >= config.max) throw Object.assign(new Error(`${trees.length - 1} worktrees already exist; the limit is ${config.max} concurrent agents (run "go-getter worktree clean" or finish a task)`), { code: WORKTREE_LIMIT });
    if (existsSync(dir)) throw new Error(`${dir} already exists`);
    git(main, 'worktree', 'add', '-b', name, dir, from ?? defaultBranch(main));
    return { path: dir, branch: name };
  });
}

// Linked worktrees in the managed location, with what `clean` would do about each.
// `only` plans just that worktree path, so a broken sibling is never inspected.
export function planClean(cwd, { only } = {}) {
  const trees = listWorktrees(cwd);
  const main = trees[0].path;
  fetchOrigin(main);
  const config = worktreeConfig(main);
  const base = worktreeRoot(main, config.location) ?? worktreeRoot(main, 'sibling');
  const target = defaultBranch(main);
  const here = tryGit(cwd, 'rev-parse', '--show-toplevel');
  return trees
    .filter((t) => !t.main && t.path.startsWith(`${base}${path.sep}`) && (!only || t.path === only))
    .map((t) => {
      try {
        return planOne(t);
      } catch (err) {
        // A worktree git cannot read (its directory deleted by hand, say) is kept, never fatal to the rest.
        return { ...t, action: 'keep', reason: `unreadable: ${String(err.message).trim().split('\n')[0]}` };
      }
    });
  function planOne(t) {
    if (!t.branch) return { ...t, action: 'keep', reason: 'detached HEAD' };
    if (t.path === here) return { ...t, action: 'keep', reason: 'current worktree' };
    if (git(t.path, 'status', '--porcelain')) return { ...t, action: 'keep', reason: 'uncommitted changes' };
    const gone = tryGit(main, 'for-each-ref', '--format=%(upstream:track)', `refs/heads/${t.branch}`) === '[gone]';
    // `worktree add -b` leaves one reflog entry; any commit adds another. A branch with no commits of its own is a task just started, not a merged one.
    const hasWork = (tryGit(main, 'reflog', 'show', '--format=%H', `refs/heads/${t.branch}`) ?? '').split('\n').filter(Boolean).length > 1;
    const behind = hasWork && tryGit(main, 'merge-base', '--is-ancestor', t.branch, target) !== null;
    const squashed = hasWork && !behind && squashMerged(main, t.branch, target);
    const viaPr = hasWork && !gone && !behind && !squashed && prMerged(main, t.branch);
    if (gone || behind || squashed || viaPr) return { ...t, action: 'remove', reason: gone ? 'remote branch deleted' : viaPr ? 'pull request merged' : `${squashed ? 'squash-merged' : 'merged'} into ${target}` };
    return { ...t, action: 'keep', reason: `not merged into ${target}` };
  }
}

// `keepBranch` leaves the local branches alone. `only` limits the removal to one worktree path; the others keep their planned action but are left alone.
export function cleanWorktrees(cwd, { dryRun = false, only, keepBranch = false } = {}) {
  const main = listWorktrees(cwd)[0].path;
  if (poolMode(main)) {
    // Pool mode: reap decides (never freeing open or closed-unmerged work) and reports in the shape `clean` prints.
    const reaped = reap(main, { dryRun });
    if (reaped.busy) return [{ action: 'keep', removed: false, branchDeleted: false, path: '-', branch: '-', reason: 'another reap is running; nothing done' }];
    return reaped.filter((r) => !only || poolStatus(main).slots.some((s) => s.slot === r.slot && s.dir === only)).map((r) => ({
      action: r.action === 'keep' ? 'keep' : 'remove', removed: r.action === 'freed', branchDeleted: r.action === 'freed', path: r.slot, branch: r.slot, reason: r.keep ? `${r.keep}: ${r.reason}` : r.reason,
    }));
  }
  // Registrations whose directory was deleted by hand would otherwise make git fail on them.
  if (!dryRun) tryGit(main, 'worktree', 'prune');
  const plan = planClean(cwd, { only });
  for (const t of plan) {
    if (t.action !== 'remove' || dryRun) continue;
    try {
      git(main, 'worktree', 'remove', t.path);
    } catch (err) {
      // Already removed by a parallel start, or locked: skip it and go on.
      t.action = 'keep';
      t.reason = `removal failed: ${String(err.stderr || err.message).trim().split('\n')[0]}`;
      continue;
    }
    t.removed = true;
    if (keepBranch) continue;
    // Squash-merged branches are not ancestors of the target, so -d refuses; keep such a branch rather than force-delete it.
    t.branchDeleted = tryGit(main, 'branch', '-d', t.branch) !== null;
  }
  if (!dryRun) tryGit(main, 'worktree', 'prune');
  return plan;
}

// After a merge: removes the linked worktree `cwd` is in, by the safe criteria of `cleanWorktrees` (remote branch gone or
// merged, no uncommitted changes), from the main checkout. The local branch stays. { main, released, reason } or null when
// `cwd` is not a linked worktree.
// Pool mode: a merge is confirmed, but the slot may hold more than it: freed only with no uncommitted file and HEAD at the merged pull
// request's head, or HEAD's patches in the base. Else it is kept. A pool failure never fails the merge: the caller prints the reason.
function releasePoolSlot(main, self) {
  const slot = poolStatus(main).slots.find((s) => s.dir === self.path || s.dir === realpathSync(self.path));
  if (!slot || slot.state !== 'claimed') return { main, path: self.path, branch: self.branch, released: false, reason: 'not a claimed pool slot' };
  fetchOrigin(main);
  const target = baseRef(main, poolConfig(main));
  const base = tryGit(main, 'rev-parse', `${target}^{commit}`);
  const kept = (reason) => ({ main, path: self.path, branch: self.branch, released: false, reason });
  const found = unsaved(slot.dir, base);
  if (found.operations.length) return kept(`${describeWork(found)}: the work stays in ${slot.slot}`);
  if (found.dirty.length) return kept(`${found.dirty.length} uncommitted files stay in ${slot.slot}`);
  const head = git(slot.dir, 'rev-parse', 'HEAD');
  if (!isLanded(main, self.branch, head, target)) return kept(`HEAD of ${slot.slot} is not in the merged pull request or ${target}; its commits stay`);
  releaseSlot(main, slot.slot, { landed: head });
  return { main, path: self.path, branch: self.branch, released: true, slot: slot.slot };
}

export function releaseWorktree(cwd) {
  const trees = listWorktrees(cwd);
  const main = trees[0].path;
  const top = tryGit(cwd, 'rev-parse', '--show-toplevel');
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const self = top && trees.find((t) => !t.main && real(t.path) === real(top));
  if (!self) return null;
  if (poolMode(main)) return releasePoolSlot(main, self);
  // Plan from the main checkout, where the worktree is not "current" and can be removed.
  const item = cleanWorktrees(main, { only: self.path, keepBranch: true }).find((t) => t.path === self.path);
  const released = item?.removed === true;
  return { main, path: self.path, branch: self.branch, released, reason: item ? item.reason : 'outside the managed location' };
}
