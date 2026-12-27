// `pool doctor`: repairs what a crash or a hand-made change left behind, and never deletes a directory. A non-worktree directory in the
// place of a slot the pool recorded is moved aside to `orphan-<slot>-<time>`; a lease that points at nothing is dropped; a pending lease is finished when its
// slot is a worktree and dropped otherwise; dead worktree records are pruned. A second run finds nothing to do.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { cleanGitEnv } from '../git-env.mjs';
import { clockNow } from '../work/ops.mjs';
import { listWorktrees } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { dropLease, isRecorded, leaseDir,pendingSlots, readLease, writeLease } from './lease.mjs';
import { withLock } from './lock.mjs';
import { forgetGoneSlots, goneReason } from './gone.mjs';
import { slotDir, slotName, slotNumbers, slotsRoot } from './state.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) }).trim();
const real = (p) => { try { return realpathSync(p); } catch { return p; } };

function size(p) {
  let total = 0;
  try {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      total += e.isDirectory() ? size(f) : statSync(f).size;
    }
  } catch { /* unreadable: counted as zero */ }
  return total;
}

// Returns [{action, slot?, path?, reason, bytes?}]; with `dryRun` nothing changes.
export function doctor(cwd, { dryRun = false } = {}) {
  const main = listWorktrees(cwd)[0].path;
  const config = poolConfig(main);
  const out = [];
  const act = (entry, fn) => { out.push(entry); if (!dryRun) fn(); };
  return withLock(main, () => {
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
        act({ action: 'move-aside', slot, path: dir, to, reason: 'a directory that is not a worktree sits in the slot', bytes: size(dir) }, () => renameSync(dir, to));
      }
      if (lease?.branch && existsSync(dir) && isTree(dir)) {
        let head = '';
        try { head = git(dir, 'branch', '--show-current'); } catch { /* unreadable: no flag */ }
        if (head !== lease.branch) out.push({ action: 'flag', slot, reason: `lease-head-mismatch: lease branch ${lease.branch}, HEAD ${head || 'detached'}; nothing changed` });
      }
      const gone = goneReason(main, slot);
      if (gone) act({ action: 'drop-lease', slot, reason: gone }, () => dropLease(main, slot));
    }
    for (const slot of pendingSlots(main)) {
      const file = path.join(leaseDir(main), `${slot}.pending.json`);
      const dir = slotDir(main, slot);
      if (existsSync(dir) && isTree(dir) && !readLease(main, slot)) {
        const { version, state, ...record } = JSON.parse(readFileSync(file, 'utf8'));
        act({ action: 'finish-claim', slot, reason: 'a claim was interrupted after its slot was made' }, () => writeLease(main, slot, record));
      } else act({ action: 'drop-pending', slot, reason: 'an interrupted claim with no slot behind it' }, () => rmSync(file, { force: true }));
    }
    if (!dryRun) forgetGoneSlots(main);
    return out;
  });
}
