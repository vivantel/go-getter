// Slot states (plan docs/plans/worktree-pool.md, WP3): cold (no directory), free (detached, on or behind the base, no tracked change,
// every untracked file ignored or listed as scratch, no lease), claimed (a lease) and unmanaged (anything else; always with a reason,
// and work is never freed on a guess). `available` is free plus cold, the one figure that says how many slots can be handed out.
import { existsSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { listWorktrees } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { corruptLease, hasPending, isRecorded, gitDirOf, isReleasing, isWarming, leaseDir, readLease, readWarmMark } from './lease.mjs';
import { ownerOf, ownerView } from './owner.mjs';
import { gitRaw as raw, tryGit as tryRun } from './git.mjs';

const real = (p) => { try { return realpathSync(p); } catch { return p; } };

export const slotName = (n) => `pool-${String(n).padStart(2, '0')}`;
export const mainCheckout = (cwd) => listWorktrees(cwd)[0].path;
export const slotsRoot = (main) => path.join(path.dirname(main), `${path.basename(main)}-wt`);
export const slotDir = (main, slot) => path.join(slotsRoot(main), slot);

// Processes whose current directory is in `dir`, for reports only: nothing is ever killed. Linux only (/proc); else none.
export function processesIn(dir) {
  if (!existsSync(dir) || !existsSync('/proc')) return [];
  const root = real(dir);
  return readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid).filter((p) => {
    try {
      const at = readlinkSync(`/proc/${p}/cwd`);
      return at === root || at.startsWith(root + path.sep);
    } catch {
      return false;
    }
  }).map(Number);
}

// 1..pool-size, then every higher number that has a directory or a lease file: a shrunk pool, or slots another tool made.
export function slotNumbers(main, config) {
  const names = [slotsRoot(main), leaseDir(main)].flatMap((d) => (existsSync(d) ? readdirSync(d) : []));
  const over = names.map((f) => /^(pool-(\d+))(?:(?:\.pending)?\.json)?$/.exec(f)).filter((m) => m && slotName(Number(m[2])) === m[1] && Number(m[2]) > config.size).map((m) => Number(m[2]));
  return [...Array.from({ length: config.size }, (_, i) => i + 1), ...[...new Set(over)].sort((a, b) => a - b)];
}

// The ref a slot starts from: the configured base on origin, else origin's default branch, else a local main or master.
export function baseRef(main, config) {
  const candidates = [config.base && `origin/${config.base}`, config.base, tryRun(main, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/main', 'origin/master', 'main', 'master'].filter(Boolean);
  const found = candidates.find((r) => tryRun(main, 'rev-parse', '--verify', '--quiet', `${r}^{commit}`));
  if (!found) throw new Error('pool: no base branch found; set the pool base answer');
  return found;
}

// Does `file` (a path relative to the slot) match a scratch pattern? `dist/` or `dist` matches the directory and what is under it;
// `*` matches within one path segment, `**` across segments.
export function isScratch(file, patterns) {
  return patterns.some((pat) => {
    const p = pat.replace(/^\.?\//, '').replace(/\/$/, '');
    if (!p) return false;
    const re = new RegExp(`^${p.split('**').map((part) => part.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}(/.*)?$`);
    return re.test(file);
  });
}

// The operations git has half done in a worktree, with the state files each keeps: [{ op, gitDir, files }].
const OPERATIONS = {
  merge: { markers: ['MERGE_HEAD'], files: ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'] },
  // `git am` shares rebase-apply/ with a rebase and marks it `applying`; `rebase --quit` refuses it.
  am: { markers: ['rebase-apply/applying'], files: ['rebase-apply'] },
  rebase: { markers: ['rebase-merge', 'rebase-apply'], unless: 'am', files: ['rebase-merge', 'rebase-apply'] },
  revert: { markers: ['REVERT_HEAD'], files: ['REVERT_HEAD', 'MERGE_MSG', 'sequencer'] },
  'cherry-pick': { markers: ['CHERRY_PICK_HEAD', 'sequencer'], unless: 'revert', files: ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'sequencer'] },
  bisect: { markers: ['BISECT_LOG'], files: ['BISECT_LOG', 'BISECT_START', 'BISECT_TERMS', 'BISECT_NAMES'] },
};
export function operations(dir) {
  const gitDir = gitDirOf(dir) ?? raw(dir, 'rev-parse', '--absolute-git-dir').trim();
  const there = (f) => existsSync(path.join(gitDir, f));
  const marked = (o) => o.markers.some(there);
  return Object.entries(OPERATIONS).filter(([, o]) => marked(o) && !(o.unless && marked(OPERATIONS[o.unless]))).map(([op, o]) => ({ op, gitDir, files: o.files.filter(there) }));
}

// The `index.lock` of a slot, or null. A killed git leaves it behind, and every checkout there fails until it is removed.
export function indexLock(dir) {
  const gitDir = gitDirOf(dir);
  const lock = gitDir && path.join(gitDir, 'index.lock');
  return lock && existsSync(lock) ? lock : null;
}

// What stops a slot with no lease from being free, or null when it is free. `base` is the base commit.
export function whyNotFree(dir, config, base, { head, baseSha } = {}) {
  const busy = operations(dir);
  if (busy.length) return { reason: 'operation-in-progress', files: busy.map((o) => o.op) };
  const lines = raw(dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean);
  const tracked = lines.filter((l) => !l.startsWith('??'));
  if (tracked.length) return { reason: 'dirty-tracked', files: tracked.slice(0, 3).map((l) => l.slice(3)) };
  const strange = lines.filter((l) => l.startsWith('??')).map((l) => l.slice(3).replace(/^"|"$/g, '')).filter((f) => !isScratch(f, config.scratch));
  if (strange.length) return { reason: 'untracked-unknown', files: strange.slice(0, 3) };
  // A HEAD that is the base has nothing outside it: no call needed.
  let ahead = head && head === baseSha ? '0' : null;
  try { ahead ??= raw(dir, 'rev-list', '--count', 'HEAD', '--not', base).trim(); } catch { return { reason: 'rev-list-failed' }; }
  if (ahead !== '0') return { reason: 'no-lease-has-commits' };
  return null;
}

// How many files of a slot hold uncommitted work (scratch aside); 0 when it cannot be read.
export function changes(dir, config) {
  if (!existsSync(dir)) return 0;
  try {
    return raw(dir, 'status', '--porcelain', '-uall').split('\n').filter((l) => l && !(l.startsWith('??') && isScratch(l.slice(3).replace(/^"|"$/g, ''), config.scratch))).length;
  } catch (err) {
    if (err.code === 'ETIMEDOUT') throw err;
    return 0;
  }
}

const warmFailed = (main, slot) => (readWarmMark(main, slot) === 'failed' ? { warmFailed: true } : {});

export function classify(main, config, n, { trees = listWorktrees(main), base = baseRef(main, config), baseSha, view } = {}) {
  const slot = slotName(n);
  const dir = slotDir(main, slot);
  const lease = readLease(main, slot);
  if (lease) {
    const head = existsSync(dir) && lease.branch ? trees.find((t) => real(t.path) === real(dir))?.branch ?? '' : null;
    const mismatch = head !== null && head !== lease.branch;
    return { slot, dir, state: 'claimed', lease, branch: lease.branch ?? null, owner: ownerOf(main, lease, view), ...(lease.ended && { orphaned: 'owner ended' }), ...(mismatch && { flag: 'lease-head-mismatch', head: head || 'detached' }), ...warmFailed(main, slot) };
  }
  if (corruptLease(main, slot)) {
    const branch = trees.find((t) => real(t.path) === real(dir))?.branch;
    return { slot, dir, state: 'unmanaged', reason: 'corrupt-lease', ...(branch && { branch }) };
  }
  if (hasPending(main, slot)) return { slot, dir, state: 'unmanaged', reason: 'pending-lease' };
  // The release command may be at work in it, or about to delete what it holds for this slot.
  if (isReleasing(main, slot)) return { slot, dir, state: existsSync(dir) ? 'free' : 'cold', releasing: true };
  if (!existsSync(dir)) return { slot, dir, state: 'cold' };
  const tree = trees.find((t) => real(t.path) === real(dir));
  if (!tree) return { slot, dir, state: 'unmanaged', reason: 'not-a-worktree' };
  if (tree.branch) return { slot, dir, state: 'unmanaged', reason: 'no-lease-has-branch', branch: tree.branch };
  if (!isRecorded(main, slot, dir)) return { slot, dir, state: 'unmanaged', reason: 'not-made-by-the-pool' };
  // The warm command may be writing here: what is seen now says nothing.
  if (isWarming(main, slot)) return { slot, dir, state: 'free', warming: true };
  if (indexLock(dir)) return { slot, dir, state: 'unmanaged', reason: 'index-locked' };
  const why = whyNotFree(dir, config, base, { head: tree.head, baseSha });
  if (why) return { slot, dir, state: 'unmanaged', reason: why.reason, ...(why.files && { files: why.files }) };
  // Never handed out: the pool was shrunk below this number.
  if (n > config.size) return { slot, dir, state: 'unmanaged', reason: 'above-pool-size' };
  return { slot, dir, state: 'free', ...warmFailed(main, slot) };
}

export function poolStatus(cwd, { config: given } = {}) {
  const trees = listWorktrees(cwd);
  const main = trees[0].path;
  const config = given ?? poolConfig(main);
  const base = baseRef(main, config);
  const baseSha = tryRun(main, 'rev-parse', `${base}^{commit}`);
  const view = ownerView(main);
  const slots = slotNumbers(main, config).map((n) => classify(main, config, n, { trees, base, baseSha, view }));
  const counts = Object.fromEntries(['cold', 'free', 'claimed', 'unmanaged'].map((s) => [s, slots.filter((x) => x.state === s).length]));
  return { main, config, slots, counts, available: counts.free + counts.cold - slots.filter((s) => s.warming || s.releasing).length };
}
