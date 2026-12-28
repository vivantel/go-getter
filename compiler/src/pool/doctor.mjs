// `pool doctor`: repairs what a crash or a hand-made change left behind, and lists what is left over. It deletes only the pool's own
// backups and moved-aside directories, and only when `pruneAfterDays` is set. A non-worktree directory in the
// place of a slot the pool recorded is moved aside to `orphan-<slot>-<time>`; a lease that points at nothing is dropped; a pending lease is finished when its
// slot is a worktree and dropped otherwise; a slot of the pool left on a branch with no lease is claimed; both claims get a lapsed owner
// and nothing is reset; dead worktree records are pruned. A second run repairs nothing more.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clockNow } from '../work/ops.mjs';
import { listWorktrees } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { backupDir, corruptLease, dropLease, forgetReleased, hasPending, isRecorded, isReleasing, leaseDir, pendingSlots, poolRoot, readLease, releasedBranches, writeLease } from './lease.mjs';
import { withLock } from './lock.mjs';
import { withReleases } from './project.mjs';
import { forgetGoneSlots, goneReason } from './gone.mjs';
import { squashMerged } from './merged.mjs';
import { baseRef, indexLock, processesIn, slotDir, slotName, slotNumbers, slotsRoot } from './state.mjs';
import { git, tryGit } from './git.mjs';

const real = (p) => { try { return realpathSync(p); } catch { return p; } };

function size(p) {
  let total = 0;
  try {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      total += e.isDirectory() ? size(f) : lstatSync(f).size;
    }
  } catch { /* unreadable: counted as zero */ }
  return total;
}

// Which `orphan-*` directories the pool itself moved aside; the file's time is when.
const orphanRecords = (main) => path.join(poolRoot(main), 'orphans');

// Backups and moved-aside directories with their age and size; pruned only past `pruneAfterDays`, and of the orphans only the pool's.
function leftovers(main, config, act, out) {
  const now = clockNow().getTime();
  const list = (root, filter) => (existsSync(root) ? readdirSync(root).filter(filter).map((name) => path.join(root, name)) : []);
  const report = (action, p, made, ours) => {
    const ageDays = Math.floor((now - statSync(made).mtimeMs) / 86400e3);
    const entry = { action, path: p, reason: `${ageDays} days old`, ageDays, bytes: size(p) };
    if (ours && config.pruneAfterDays != null && ageDays >= config.pruneAfterDays) {
      act({ ...entry, action: `delete-${action}`, reason: `${ageDays} days old, past the prune age` }, () => {
        rmSync(p, { recursive: true, force: true });
        if (made !== p) rmSync(made, { force: true });
      });
    } else out.push(entry);
  };
  for (const p of list(backupDir(main), () => true)) report('backup', p, p, true);
  for (const p of list(slotsRoot(main), (f) => f.startsWith('orphan-'))) {
    const record = path.join(orphanRecords(main), path.basename(p));
    const ours = existsSync(record);
    report('orphan', p, ours ? record : p, ours);
  }
}

// Merged branches of released slots: listed, never deleted.
function mergedBranches(main, config, out, dryRun) {
  const released = releasedBranches(main);
  if (!released.length) return;
  const target = baseRef(main, config);
  const held = new Set(slotNumbers(main, config).map((n) => readLease(main, slotName(n))?.branch));
  for (const branch of released) {
    const ref = `refs/heads/${branch}`;
    const exists = () => tryGit(main, 'rev-parse', '--verify', '--quiet', ref) !== null;
    if (!exists()) {
      // A release may write this marker meanwhile: look again under the lock it holds.
      if (!dryRun) withLock(main, () => { if (!exists()) forgetReleased(main, branch); });
      continue;
    }
    if (held.has(branch)) continue;
    let merged = squashMerged(main, branch, target);
    try { git(main, 'merge-base', '--is-ancestor', ref, target); merged = true; } catch { /* not an ancestor */ }
    if (merged) out.push({ action: 'merged-branch', branch, reason: `${branch} is merged into ${target}; delete it yourself if it is not needed` });
  }
}

// Returns [{action, slot?, path?, reason, bytes?}]; with `dryRun` nothing changes.
export function doctor(cwd, { dryRun = false } = {}) {
  const main = listWorktrees(cwd)[0].path;
  const config = poolConfig(main);
  const out = [];
  const act = (entry, fn) => { out.push(entry); if (!dryRun) fn(); };
  // A claim finished for a dead claimer: old enough that its owner reads as lapsed.
  const lapsed = () => new Date(clockNow().getTime() - (config.sessionTtlSeconds + 86400) * 1000).toISOString();
  const found = withReleases(main, config, (releases) => withLock(main, () => {
    // Every writer of these holds the lock, so one found now is a crash's.
    for (const f of existsSync(leaseDir(main)) ? readdirSync(leaseDir(main)).filter((x) => x.endsWith('.tmp')) : []) {
      const file = path.join(leaseDir(main), f);
      act({ action: 'drop-tmp', path: file, reason: 'an interrupted lease write' }, () => rmSync(file, { force: true }));
    }
    const dead = listWorktrees(main).filter((t) => t.prunable);
    if (dead.length) act({ action: 'prune', reason: `${dead.length} worktree record(s) whose directory is gone` }, () => git(main, 'worktree', 'prune'));
    const trees = listWorktrees(main);
    const isTree = (dir) => trees.some((t) => real(t.path) === real(dir));
    const stamp = clockNow().toISOString().replace(/[:.]/g, '-');
    for (const n of slotNumbers(main, config)) {
      const slot = slotName(n);
      const dir = slotDir(main, slot);
      const lease = readLease(main, slot);
      // Above the pool size nothing is moved: those directories may be another tool's.
      const ours = isRecorded(main, slot, dir);
      if (n <= config.size && existsSync(dir) && isTree(dir) && !ours && !trees.find((t) => real(t.path) === real(dir)).branch) {
        out.push({ action: 'flag', slot, reason: `not a slot the pool made; if it is free to use, run "go-getter pool adopt ${slot} --free"; nothing changed` });
      }
      if (n <= config.size && existsSync(dir) && !isTree(dir) && ours) {
        const to = path.join(slotsRoot(main), `orphan-${String(n).padStart(2, '0')}-${stamp}`);
        act({ action: 'move-aside', slot, path: dir, to, reason: 'a directory that is not a worktree sits in the slot', bytes: size(dir) }, () => {
          renameSync(dir, to);
          mkdirSync(orphanRecords(main), { recursive: true });
          writeFileSync(path.join(orphanRecords(main), path.basename(to)), '');
        });
      }
      if (lease?.branch && existsSync(dir) && isTree(dir)) {
        let head = '';
        try { head = git(dir, 'branch', '--show-current'); } catch { /* unreadable: no flag */ }
        if (head !== lease.branch) out.push({ action: 'flag', slot, reason: `lease-head-mismatch: lease branch ${lease.branch}, HEAD ${head || 'detached'}; nothing changed` });
      }
      const branch = !lease && !corruptLease(main, slot) && !hasPending(main, slot) && !isReleasing(main, slot) && ours && existsSync(dir) && trees.find((t) => real(t.path) === real(dir))?.branch;
      if (branch) {
        act({ action: 'claim', slot, reason: `a slot of the pool is on ${branch} with no lease; claimed, nothing reset` }, () => {
          const at = lapsed();
          // The fork point, not today's base: a branch behind an advanced base has not moved, so it does not read as merged.
          const target = git(main, 'rev-parse', `${baseRef(main, config)}^{commit}`);
          let base = target; // unrelated histories have no fork point
          try { base = git(dir, 'merge-base', 'HEAD', target); } catch { /* keep the base */ }
          writeLease(main, slot, { branch: git(dir, 'branch', '--show-current'), claimedAt: at, heartbeatAt: at, base, tip: git(dir, 'rev-parse', 'HEAD'), session: null, worker: null, workerKind: null });
        });
      }
      const lock = existsSync(dir) && isTree(dir) && indexLock(dir);
      if (lock) out.push({ action: 'flag', slot, reason: `index-locked: a git command was cut off, or one still runs; when none runs in ${dir}, remove the lock with: rm '${lock}'` });
      const gone = goneReason(main, slot);
      if (gone) act({ action: 'drop-lease', slot, reason: gone }, () => {
        releases.add(slot, lease, 'reaped');
        dropLease(main, slot);
      });
    }
    for (const slot of pendingSlots(main)) {
      const file = path.join(leaseDir(main), `${slot}.pending.json`);
      const dir = slotDir(main, slot);
      if (existsSync(dir) && isTree(dir) && !readLease(main, slot)) {
        const { version, state, ...record } = JSON.parse(readFileSync(file, 'utf8'));
        const at = lapsed();
        act({ action: 'finish-claim', slot, reason: 'a claim was interrupted after its slot was made' }, () => writeLease(main, slot, { ...record, claimedAt: at, heartbeatAt: at }));
      } else act({ action: 'drop-pending', slot, reason: 'an interrupted claim with no slot behind it' }, () => rmSync(file, { force: true }));
    }
    if (!dryRun) forgetGoneSlots(main);
    leftovers(main, config, act, out);
    for (const n of slotNumbers(main, config)) {
      const slot = slotName(n);
      const dir = slotDir(main, slot);
      if (readLease(main, slot) || !isRecorded(main, slot, dir)) continue;
      const pids = processesIn(dir);
      if (pids.length) out.push({ action: 'process', slot, reason: `processes still run inside the freed slot: ${pids.join(', ')}; nothing is stopped` });
    }
    return out;
  }));
  // Only a listing, and a git check per released branch: nothing waits on the lock for it.
  mergedBranches(main, config, found, dryRun);
  return found;
}
