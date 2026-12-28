// Pool slots: `<main>-wt/pool-NN` (the sibling location of decision 0041). A slot is cold (no directory), free (detached on the base,
// clean, no lease), claimed (a lease) or unmanaged (anything else, with a reason). WP3 refines the free test and the reasons.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { claimSettings, clockNow, identity } from '../work/ops.mjs';
import { readRecord, updateRecord } from '../work/ledger.mjs';
import { claimExpired } from '../work/scope-gate.mjs';
import { fetchOrigin, listWorktrees } from '../worktree.mjs';
import { withLock } from './lock.mjs';
import { callerSession, namedSession } from './caller.mjs';
import { isLanded } from './merged.mjs';
import { ownerOf } from './owner.mjs';
import { backupDir, clearWarmMark, corruptLease, commandIn, dropLease, ensurePoolRoot, isRecorded, isReleasing, makingSlot, readLease, readWarmMark, recordSlot, setWarmMark, updateLease, writeLease } from './lease.mjs';
import { baseRef, classify, mainCheckout, operations, slotDir, slotName, slotNumbers, slotsRoot } from './state.mjs';
import { reap } from './reap.mjs';
import { poolConfig } from './config.mjs';
import { dropGoneLeases } from './gone.mjs';
import { warnDefault, withReleases } from './project.mjs';
import { warmClaimed } from './warm.mjs';
import { git as run, gitRaw as runRaw, tryGit as tryRun } from './git.mjs';

export { slotName, slotsRoot, slotDir, mainCheckout, baseRef, poolStatus } from './state.mjs';

// Claims the lowest usable slot for `branch` (named), `session` (unnamed) or both (named, and owned by the session so a session end finds it).
export function acquire(cwd, { branch, session: given, log = warnDefault, wait = true } = {}) {
  // A slot with no branch is asked for by name: the host's id alone does not claim one.
  if (!branch && !given && !process.env.GO_GETTER_SESSION) throw new Error('pool acquire: give --branch <name> or --session <id> (both name the slot for the session)');
  const session = callerSession(given) ?? undefined;
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  if (branch && !new RegExp(config.branchPattern).test(branch)) throw new Error(`branch "${branch}" does not match the pool's branch pattern ${config.branchPattern}`);
  fetchOrigin(main); // outside the lock: the network is never called while holding it
  const dropGone = (releases) => dropGoneLeases(main, { config, releases }); // a vanished slot's lease must not block its own branch or a free slot
  // Says whether the warm command is owed to the slot: it was just made, or an earlier run did not succeed.
  const owesWarm = (slot, made) => {
    if (made) clearWarmMark(main, slot);
    if (!config.warmCommand || !(made || readWarmMark(main, slot))) return false;
    setWarmMark(main, slot, 'due');
    return true;
  };
  const take = (releases, passed = new Set()) => {
    dropGone(releases);
    run(main, 'worktree', 'prune'); // a registered worktree whose directory is gone would make `worktree add` refuse
    // Leases only: the state of a slot is read when it is a candidate, never of every slot.
    const all = slotNumbers(main, config).map((n) => ({ n, slot: slotName(n), dir: slotDir(main, slotName(n)), lease: readLease(main, slotName(n)) }));
    // The session's own claim is returned again (a session holds one slot; the branch of its own claim is not "already exists").
    const own = all.find((s) => s.lease && session && s.lease.session === session && s.lease.sessionFrom !== 'call' && (!branch || s.lease.branch === branch));
    // Coming back is a sign of life: without it a reap could free the slot just handed back.
    if (own) {
      // Sibling agents share the host's id: it does not hand one of them another's unsaved work.
      const found = branch && !namedSession(given) && existsSync(own.dir) ? unsaved(own.dir, run(main, 'rev-parse', `${baseRef(main, config)}^{commit}`)) : null;
      if (found && holdsWork(found)) throw new Error(`branch "${branch}" already exists; ${own.slot} already holds ${branch} with ${describeWork(found)} (${own.dir}); continue there if the work is yours, or take another branch`);
      const heartbeatAt = clockNow().toISOString();
      updateLease(main, own.slot, { heartbeatAt, ...tipNow(own.dir) });
      return { got: { slot: own.slot, path: own.dir, ...own.lease, heartbeatAt }, warm: owesWarm(own.slot, false) };
    }
    // A branch a slot still holds is refused; one left behind by a released slot is resumed (release never deletes branches).
    const exists = branch && tryRun(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    const trees = listWorktrees(main);
    const real = (p) => { try { return realpathSync(p); } catch { return p; } };
    const checkedOut = new Set(all.map((s) => real(s.dir)));
    if (exists && (all.some((s) => s.lease?.branch === branch) || trees.some((t) => t.branch === branch && checkedOut.has(real(t.path))))) throw new Error(`branch "${branch}" already exists; release or reuse its slot`);
    // A free slot (warm already) before a cold one; a warming one is not handed out.
    const base = baseRef(main, config);
    const seen = [];
    let target = null;
    let cold = null;
    let unwarmed = null;
    for (const s of all.filter((x) => !x.lease && x.n <= config.size && !passed.has(x.slot))) {
      const found = classify(main, config, s.n, { trees, base });
      seen.push(found);
      if (found.releasing) continue;
      if (found.state === 'free' && !found.warming) {
        if (config.warmCommand && readWarmMark(main, s.slot)) { unwarmed ??= found; continue; }
        target = found;
        break;
      }
      if (found.state === 'cold') cold ??= found;
    }
    target ??= unwarmed ?? cold;
    if (!target) {
      const count = (test) => seen.filter(test).length;
      const unmanaged = count((s) => s.state === 'unmanaged');
      const warming = count((s) => s.warming);
      const releasing = count((s) => s.releasing);
      const foreign = seen.find((s) => s.reason === 'not-made-by-the-pool');
      const hint = foreign ? `; if ${foreign.slot} is free to use, run "go-getter pool adopt ${foreign.slot} --free"` : '';
      throw Object.assign(new Error(`the pool is full: ${all.filter((s) => s.lease).length} of ${config.size} slots are claimed${unmanaged ? ` and ${unmanaged} are unmanaged (run "go-getter pool status")` : ''}${warming ? ` and ${warming} are warming` : ''}${releasing ? ` and ${releasing} are releasing` : ''}${hint}`), { poolFull: true });
    }
    const ref = baseRef(main, config);
    const baseSha = run(main, 'rev-parse', `${ref}^{commit}`);
    ensurePoolRoot(main);
    mkdirSync(slotsRoot(main), { recursive: true });
    const warm = owesWarm(target.slot, target.state === 'cold');
    try {
      if (target.state === 'cold') makingSlot(main, target.slot, target.dir, () => run(main, 'worktree', 'add', '--detach', target.dir, baseSha));
      else run(target.dir, 'checkout', '-q', '--detach', baseSha);
      if (branch) run(target.dir, 'switch', '-q', ...(exists ? [branch] : ['-c', branch, baseSha]));
    } catch (err) {
      // A lock left in this one slot says nothing about the next candidate; any other failure would repeat there.
      if (!/index\.lock': File exists/.test(String(err.stderr))) throw err;
      log(`pool: ${target.slot} is index-locked; trying another slot`);
      return take(releases, passed.add(target.slot));
    }
    let worker = null;
    let workerKind = null;
    try { ({ id: worker, kind: workerKind } = identity(target.dir)); } catch { /* no identity: the lease records none */ }
    const claimedAt = clockNow().toISOString();
    const tip = run(target.dir, 'rev-parse', 'HEAD');
    const record = { tip, branch: branch ?? null, claimedAt, epoch: Math.floor(Date.parse(claimedAt) / 1000), heartbeatAt: claimedAt, base: baseSha, session: session ?? null, worker, workerKind };
    writeLease(main, target.slot, record);
    return { got: { slot: target.slot, path: target.dir, ...record }, warm, fresh: true };
  };
  // The claim command (and, for a caller that does not wait, the warm command) is queued under the lock and run outside it.
  const claim = (releases) => withLock(main, () => {
    const r = take(releases);
    if (r.fresh) releases.claim(r.got.slot, r.got);
    if (r.warm && !wait) releases.warm(r.got.slot);
    return r;
  });
  const attempt = () => withReleases(main, config, claim, log, { wait });
  const ready = ({ got, warm }) => {
    if (warm && wait) warmClaimed(main, config, log, got.slot);
    return got;
  };
  // A vanished slot is dropped first, so its release command has run before the slot is looked for.
  if (config.onRelease && dropGoneLeases(main, { config, dryRun: true }).length) withReleases(main, config, (releases) => withLock(main, () => dropGone(releases)), log, { wait });
  try {
    return ready(attempt());
  } catch (err) {
    if (!err.poolFull) throw err;
    // Full: slots whose work is merged are freed first (outside the lock: reap decides with `gh` and takes the lock itself), then once more.
    try { reap(main, { onlyMerged: true, wait }); } catch { /* best effort: the refusal below stands */ }
    return ready(attempt());
  }
}

// What the slot's HEAD is as it is handed out: what had landed by then proves nothing about work started after (see reap).
export const tipNow = (dir) => {
  const tip = existsSync(dir) ? tryRun(dir, 'rev-parse', 'HEAD') : null;
  return tip ? { tip } : {};
};

// `status -z` entries as "XY path": names are never quoted or escaped, and a rename's old name (a field of its own) is dropped.
function statusEntries(dir) {
  const fields = runRaw(dir, 'status', '--porcelain', '-z', '-uall').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    out.push(fields[i]);
    if (/[RC]/.test(fields[i].slice(0, 2))) i++;
  }
  return out;
}

// The commits an unfinished operation points at, which the bundle must hold too.
function operationHeads(found) {
  // BISECT_START names where the bisect began (a branch or a commit): `bisect reset` is the only way back to detached commits.
  return found.flatMap((o) => ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_START', 'rebase-merge/orig-head', 'rebase-apply/orig-head']
    .map((f) => path.join(o.gitDir, f))
    .filter((f) => existsSync(f))
    .flatMap((f) => readFileSync(f, 'utf8').split(/\s+/).filter(Boolean)));
}

// Work in a slot that exists nowhere else: uncommitted changes, an unfinished operation, or commits neither in the base nor on any
// remote branch. `branch` also counts that branch's commits, for a caller about to delete it.
export function unsaved(dir, baseSha, { branch } = {}) {
  const dirty = statusEntries(dir);
  const busy = operations(dir);
  const ref = branch && tryRun(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) ? `refs/heads/${branch}` : null;
  const tips = ['HEAD', ...(ref ? [ref] : []), ...new Set(operationHeads(busy))];
  const unpushed = run(dir, 'rev-list', ...tips, '--not', baseSha, '--remotes').split('\n').filter(Boolean);
  return { dirty, unpushed, operations: busy, tips };
}

export const holdsWork = (found) => Boolean(found.dirty.length || found.unpushed.length || found.operations?.length);

export const opNote = (o) => `${o.op === 'am' ? 'an' : 'a'} ${o.op} in progress`;

export function describeWork({ dirty, unpushed, operations: busy = [] }) {
  return [`${dirty.length} changed files`, `${unpushed.length} unpushed commits`, ...busy.map(opNote)].join(', ');
}

// Writes what would be lost to <main>/.go-getter/pool/backup/<slot>-<stamp>/: every changed or untracked file at its path, patches of
// the tracked and the staged changes, the state of an unfinished operation, and a bundle of the unpushed commits. Returns the
// directory. Throws when anything could not be saved, so the caller does not free the slot.
export function backup(main, slot, dir, baseSha, { dirty, unpushed, operations: busy = [], tips = ['HEAD'] }) {
  const out = path.join(backupDir(main), `${slot}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(path.join(out, 'files'), { recursive: true });
  for (const entry of dirty) {
    const file = entry.slice(3);
    const from = path.join(dir, file);
    if (lstatSync(from, { throwIfNoEntry: false })) cpSync(from, path.join(out, 'files', file), { recursive: true, verbatimSymlinks: true });
    else if (!entry.slice(0, 2).includes('D')) throw new Error(`${slot}: ${file} could not be saved`);
  }
  // git writes the patch itself: untrimmed, and not bounded by a pipe buffer.
  for (const [name, args] of [['work.patch', ['HEAD']], ['staged.patch', ['--cached']]]) {
    const file = path.join(out, name);
    run(dir, 'diff', '--binary', '--no-ext-diff', '--no-textconv', `--output=${file}`, ...args);
    if (!statSync(file).size) rmSync(file);
  }
  for (const o of busy) {
    for (const f of o.files) cpSync(path.join(o.gitDir, f), path.join(out, 'operation', f), { recursive: true });
  }
  if (unpushed.length) {
    // A bundle holds refs, not bare commits: the operation's commits get a ref of their own while it is written.
    const temp = [];
    try {
      const refs = tips.map((tip) => {
        if (!/^[0-9a-f]{40,}$/.test(tip)) return tip;
        const ref = `refs/go-getter/backup/${slot}/${tip}`;
        run(dir, 'update-ref', ref, tip);
        temp.push(ref);
        return ref;
      });
      run(dir, 'bundle', 'create', path.join(out, 'commits.bundle'), ...refs, '--not', baseSha);
    } finally {
      for (const ref of temp) tryRun(dir, 'update-ref', '-d', ref);
    }
  }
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
export function free(main, slot, lease, baseSha, { merged = false, how = 'released', releases } = {}) {
  const dir = slotDir(main, slot);
  const claims = releaseClaims(main, dir);
  if (existsSync(dir)) {
    const busy = operations(dir).map((o) => o.op);
    for (const op of busy) if (op !== 'bisect') run(dir, op, '--quit');
    run(dir, 'reset', '-q', '--hard');
    run(dir, 'clean', '-qfd');
    if (busy.includes('bisect')) run(dir, 'bisect', 'reset', 'HEAD');
    run(dir, 'checkout', '-q', '--detach', baseSha);
  }
  if (merged && lease.branch) tryRun(main, 'branch', '-D', lease.branch);
  if (existsSync(dir)) recordSlot(main, slot, dir); //a slot leased before the record existed stays the pool's
  releases?.add(slot, lease, how);
  dropLease(main, slot);
  return claims;
}

// The HEAD of a slot whose unpushed commits have landed (a squash merge leaves them on no remote branch), or undefined. Asked before
// the lock is taken: it fetches and may call `gh`.
function landedHead(main, config, slot) {
  const dir = slotDir(main, slot);
  if (!existsSync(dir)) return undefined;
  const lease = readLease(main, slot);
  const look = () => unsaved(dir, lease?.base ?? run(main, 'rev-parse', `${baseRef(main, config)}^{commit}`));
  const found = look();
  if (!found.unpushed.length || found.dirty.length || found.operations.length) return undefined;
  fetchOrigin(main);
  const head = run(dir, 'rev-parse', 'HEAD');
  const branch = lease?.branch ?? tryRun(dir, 'branch', '--show-current');
  return isLanded(main, branch, head, baseRef(main, config)) ? head : undefined;
}

// The slot `target` names: its number, its name or directory, or the branch it holds (a lease's first, else a slot's HEAD). `branch`
// is set when the branch named it.
function slotFor(main, config, cwd, target) {
  if (/^\d+$/.test(target)) return { slot: slotName(Number(target)) };
  if (/^pool-\d+$/.test(target)) return { slot: target };
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const dir = path.resolve(cwd, target);
  if (/^pool-\d+$/.test(path.basename(dir)) && real(path.dirname(dir)) === real(slotsRoot(main))) return { slot: path.basename(dir) };
  const slots = slotNumbers(main, config).map(slotName);
  const trees = listWorktrees(main);
  const found = slots.find((s) => readLease(main, s)?.branch === target)
    ?? slots.find((s) => !readLease(main, s) && trees.some((t) => t.branch === target && real(t.path) === real(slotDir(main, s))));
  if (!found) throw new Error(`no pool slot holds "${target}" (give a slot, its number, or its branch)`);
  return { slot: found, branch: target };
}

// Is the slot's claim another session's, and that session alive? A caller with no id of its own passes a claim recorded from a tool call.
export const heldByAnother = (main, lease, caller) => Boolean(lease?.session && (lease.sessionFrom !== 'call' || caller) && !lease.heirs?.includes(caller) && !lease.ended && lease.session !== caller && ownerOf(main, lease).state === 'live');

// Frees a claimed slot: refuses unsaved or unique work unless forced; `backup` archives it first (and implies force). `landed` is a
// HEAD the caller has proved merged: its unpushed commits are not unique work, and the merge, not the owner, ends the claim.
// A live claim of another session is released only by a caller who names what it holds (`expect`) or forces it.
export function release(cwd, target, { force = false, backup: doBackup = false, expect, landed } = {}) {
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  const { slot, branch: named } = slotFor(main, config, cwd, target);
  const proven = landed ?? (force || doBackup ? undefined : landedHead(main, config, slot));
  return withReleases(main, config, (releases) => withLock(main, () => {
    if (isReleasing(main, slot)) throw new Error(`${slot} is releasing; its release command has not ended`);
    // Resetting it under a running warm or claim command would take its files away mid-use, --force or not.
    const busy = commandIn(main, slot);
    if (busy) throw new Error(`${slot} is ${busy}; run this again when its ${busy === 'warming' ? 'warm' : 'claim'} command is done`);
    const lease = readLease(main, slot);
    const dir = slotDir(main, slot);
    const ref = baseRef(main, config);
    const baseSha = run(main, 'rev-parse', `${ref}^{commit}`);
    const head = existsSync(dir) ? tryRun(dir, 'branch', '--show-current') || null : null;
    const holds = lease ? lease.branch ?? null : head;
    // Found by its branch before the lock: the slot may have been released and claimed again since.
    if (named && holds !== named) throw new Error(`${slot} no longer holds "${named}" (it holds ${holds ?? 'no branch'}); not released`);
    // --expect <branch|-> names what the caller believes the slot holds (`-` for an unnamed slot); a mismatch refuses, --force included.
    if (expect !== undefined && (expect === '-' ? null : expect) !== holds) throw new Error(`${slot} expects ${expect === '-' ? 'an unnamed slot' : expect} but holds ${holds ?? 'no branch'}; not released`);
    // A session recorded from a tool call may be a bystander's: only a caller with no id of its own passes it.
    const caller = callerSession();
    if (!force && expect === undefined && !landed && heldByAnother(main, lease, caller)) {
      throw new Error(`${slot} is held by another session that is alive (session ${lease.session}); it releases the slot itself. If you mean to release it anyway, name what it holds with --expect ${holds ?? '-'}, or use --force`);
    }
    if (!lease) {
      // Lost lease (row 40): say what the slot holds; free it only when that loses nothing.
      // A corrupt lease with no directory behind it has nothing to lose: releasing it is its way back.
      if (!existsSync(dir) && !corruptLease(main, slot)) throw new Error(`${slot} holds no lease and has no directory`);
      // Not the pool's to reset, --force included: it may be another tool's claim.
      if (existsSync(dir) && !isRecorded(main, slot, dir)) throw new Error(`${slot} is not a slot the pool made; take it in with "go-getter pool adopt ${slot}" (add --free for a clean, detached one with nothing outside the base)`);
      const found = existsSync(dir) ? unsaved(dir, baseSha) : { dirty: [], unpushed: [] };
      if (proven && found.unpushed.length && run(dir, 'rev-parse', 'HEAD') === proven) found.unpushed = [];
      const lost = holdsWork(found);
      if (lost && !force && !doBackup) throw new Error(`${slot} holds no lease; HEAD is ${head ?? 'detached'} with ${describeWork(found)}; commit and push it, or use --backup or --force`);
      const saved = lost && doBackup ? backup(main, slot, dir, baseSha, found) : null;
      const claims = free(main, slot, { branch: head }, baseSha, { how: lost || force ? 'forced' : 'released', releases });
      return { slot, path: dir, branch: head, backup: saved, lostLease: true, claims };
    }
    const found = existsSync(dir) ? unsaved(dir, lease.base ?? baseSha) : { dirty: [], unpushed: [] };
    if (proven && found.unpushed.length && run(dir, 'rev-parse', 'HEAD') === proven) found.unpushed = [];
    const lost = holdsWork(found);
    let saved = null;
    if (lost && !force && !doBackup) throw new Error(`${slot} holds work that exists nowhere else (${describeWork(found)}); commit and push it, or use --backup or --force`);
    if (lost && doBackup) saved = backup(main, slot, dir, lease.base ?? baseSha, found);
    const claims = free(main, slot, lease, baseSha, { how: lost || force ? 'forced' : 'released', releases });
    return { slot, path: dir, branch: lease.branch ?? null, backup: saved, claims };
  }));
}
