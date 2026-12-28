// `pool reap`: frees claimed slots whose work is finished (merged.mjs decides). It never frees a closed-unmerged slot, and frees an open-pull-request slot only after the owner has been gone `pushedFreeSeconds` with nothing unsaved, and a
// merged slot holding uncommitted or unpushed work is archived to <pool>/backup/ first, with what was saved recorded in the result.
// Decisions (which may call `gh`) are made outside the lock; under it each slot is re-checked and then freed, so the lock is never held
// across the network. One fetch happens first.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { clockNow } from '../work/ops.mjs';
import { fetchOrigin } from '../worktree.mjs';
import { poolConfig } from './config.mjs';
import { clearEndFailed, commandIn, endFailedSlots, openLog, readEndFailed, readLease } from './lease.mjs';
import { single, withLock } from './lock.mjs';
import { withReleases } from './project.mjs';
import { batchedPrs, decide } from './merged.mjs';
import { backup, describeWork, free, holdsWork, unsaved } from './slots.mjs';
import { lastBeat, ownerOf, ownerView } from './owner.mjs';
import { endSession } from './session.mjs';
import { baseRef, mainCheckout, poolStatus, processesIn, slotDir } from './state.mjs';
import { git, tryGit } from './git.mjs';


// [{slot, action: 'freed' | 'would-free' | 'keep', keep?, reason, backup?, claims?}] for every claimed slot. `claims` lists the work claims
// made from a freed slot (`releaseClaims`): an expired one was released with it, a live one is kept and named so its owner can release it.
// `onlyMerged` (acquire's last resort when the pool is full) frees only work that landed, never a lapsed owner's slot.
// One reap at a time (a dry run changes nothing and needs no turn). With another one running the result is empty and marked `busy`;
// `onlyMerged` waits for it, since it frees what the caller is after.
export function reap(cwd, options = {}) {
  const main = mainCheckout(cwd);
  if (options.dryRun) return run(main, options);
  return single(main, 'reap', () => run(main, options), { busy: Object.assign([], { busy: true }), waitMs: options.onlyMerged ? 15000 : 0 });
}

function run(main, { dryRun = false, prs, onlyMerged = false, log: given, wait = true }) {
  const log = given ?? (() => {});
  const config = poolConfig(main);
  fetchOrigin(main);
  const target = baseRef(main, config);
  const now = clockNow();
  const results = dryRun || onlyMerged ? [] : retryEnds(main, log, wait);
  const claimed = poolStatus(main, { config }).slots.filter((s) => s.state === 'claimed');
  // Settings once; the claim record is read again for each slot, since an owner may wake while this runs.
  const { settings } = ownerView(main);
  const asked = prs ?? batchedPrs(main, claimed.map((s) => s.branch).filter(Boolean));
  const look = (s) => {
    const busy = commandIn(main, s.slot);
    if (busy) return { merged: false, keep: busy, reason: `${busy}: its command still runs` };
    if (!existsSync(s.dir)) return { merged: false, keep: 'missing-dir', reason: 'the slot directory is gone and its lease stays; `pool doctor` drops it once nothing is lost, `pool release` frees it' };
    const d = decide(main, { lease: s.lease, dir: s.dir, target, now, graceSeconds: config.claimGraceSeconds, ttlSeconds: config.sessionTtlSeconds, prs: asked });
    return liveOwner(main, settings, s.lease, keepUnproved(main, target, s, idleSession(main, config, settings, target, s, endedOwner(main, config, settings, target, s, idleWork(main, target, s, d)))));
  };
  const plan = claimed
    .map((s) => {
      // One slot that cannot be read does not stop the others.
      try {
        return { slot: s.slot, dir: s.dir, lease: s.lease, ...look(s) };
      } catch (err) {
        log(`${s.slot}: not read: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
        return { slot: s.slot, dir: s.dir, lease: s.lease, merged: false, keep: 'error', reason: String(err.message).split('\n')[0] };
      }
    });
  for (const p of plan) {
    if (onlyMerged && p.keepBranch) continue;
    if (!p.merged || dryRun) {
      results.push({ slot: p.slot, action: p.merged ? 'would-free' : 'keep', ...(p.keep && { keep: p.keep }), reason: p.reason });
      continue;
    }
    try {
      results.push(withReleases(main, config, (releases) => withLock(main, () => {
        const lease = readLease(main, p.slot);
        // Claimed again (or released) since the decision: leave it.
        if (!lease || lease.claimedAt !== p.lease.claimedAt || lease.branch !== p.lease.branch) return { slot: p.slot, action: 'keep', keep: 'changed', reason: 'the lease changed since it was read' };
        const busy = commandIn(main, p.slot);
        if (busy) return { slot: p.slot, action: 'keep', keep: busy, reason: `${busy}: its command still runs` };
        // The owner may have woken since the decision.
        const still = liveOwner(main, settings, lease, p);
        if (!still.merged) return { slot: p.slot, action: 'keep', keep: still.keep, reason: still.reason };
        const baseSha = git(main, 'rev-parse', `${target}^{commit}`);
        const dir = slotDir(main, p.slot);
        // A branch about to be deleted counts too: HEAD may have left it.
        const found = unsaved(dir, baseSha, { branch: p.keepBranch ? null : lease.branch });
        if ((p.keepBranch || p.ageOnly) && holdsWork(found)) return { slot: p.slot, action: 'keep', keep: 'orphaned', reason: 'the owner returned or added work since the decision' };
        const unproved = p.keepBranch ? null : notProved(main, lease, dir, baseSha);
        if (unproved) return { slot: p.slot, action: 'keep', keep: 'orphaned', reason: unproved };
        let saved = null;
        if (holdsWork(found)) saved = backup(main, p.slot, dir, baseSha, found);
        const claims = free(main, p.slot, lease, baseSha, { merged: !p.keepBranch, how: 'reaped', releases });
        const processes = processesIn(dir);
        return { slot: p.slot, action: 'freed', reason: p.reason, ...(processes.length && { processes }), ...(claims.length && { claims }), ...(saved && { backup: saved, saved: { files: found.dirty.length, commits: found.unpushed.length } }) };
      }), given, { wait }));
    } catch (err) {
      log(`${p.slot}: not freed: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
      results.push({ slot: p.slot, action: 'keep', keep: 'error', reason: String(err.message).trim().split('\n')[0] });
    }
  }
  return results;
}

// No slot is freed while its owner is alive, however its work was proved finished; the owner's own `release` does not pass here.
function liveOwner(main, settings, lease, d) {
  if (!d.merged || ownerOf(main, lease, { settings }).state !== 'live') return d;
  return { merged: false, keep: 'live-owner', reason: `${d.reason}, but its owner is alive; it releases the slot itself` };
}

// Session ends that failed are tried again, unless the session has shown life since (`resume` and `beat` drop the mark at once).
function retryEnds(main, log, wait) {
  const sessions = new Set();
  for (const slot of endFailedSlots(main)) {
    const failed = readEndFailed(main, slot);
    const lease = readLease(main, slot);
    const stale = !failed || !lease || lease.claimedAt !== failed.claimedAt || lease.session !== failed.session || lastBeat(main, lease) > Date.parse(failed.at) + 60000;
    if (stale) clearEndFailed(main, slot);
    else sessions.add(failed.session);
  }
  const out = [];
  for (const session of sessions) {
    try {
      for (const r of endSession(main, session, { retry: true, wait }).slots) {
        const freed = r.action === 'freed';
        out.push({ slot: r.slot, action: freed ? 'freed' : 'keep', ...(!freed && { keep: r.action === 'failed' ? 'error' : 'orphaned' }), reason: `session end retried: ${r.reason}`, ...(r.claims && { claims: r.claims }) });
      }
    } catch (err) {
      log(`session ${session}: end not retried: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    }
  }
  return out;
}

// A `plan run` slot's session names the process that drives it; while that runs the slot stays, however old.
function runAlive(session) {
  const pid = Number(/^drive-.*-(\d+)$/.exec(session ?? '')?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Why a slot whose merge is proved stays all the same, or null: what it holds is not what that proof spoke of. Either HEAD left the
// lease branch and holds work, or the branch has not moved since the claim and the files or the operation here were started after it.
function notProved(main, lease, dir, baseSha) {
  if (!lease.branch) return null;
  const head = git(dir, 'branch', '--show-current');
  const tip = tryGit(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${lease.branch}`);
  const found = unsaved(dir, baseSha);
  if (head !== lease.branch && holdsWork(found)) return `HEAD is ${head || 'detached'}, not ${lease.branch}, and ${describeWork(found)} stay`;
  if (lease.tip && lease.tip === tip && (found.dirty.length || found.operations.length)) return `${lease.branch} has no commit since the claim, and ${describeWork(found)} stay`;
  return null;
}

function keepUnproved(main, target, s, d) {
  if (!d.merged || d.keepBranch) return d;
  const reason = notProved(main, s.lease, s.dir, git(main, 'rev-parse', `${target}^{commit}`));
  return reason ? { merged: false, keep: 'orphaned', reason } : d;
}

// An unnamed session slot is freed once its owner has not beaten for the session ttl and it holds nothing unsaved.
function idleSession(main, config, settings, target, s, d) {
  if (d.merged || d.keep !== 'session') return d;
  const owner = ownerOf(main, s.lease, { settings });
  if (owner.state !== 'lapsed' || owner.ageSeconds < config.sessionTtlSeconds || runAlive(s.lease.session)) return d;
  const found = unsaved(s.dir, git(main, 'rev-parse', `${target}^{commit}`));
  if (holdsWork(found)) return { merged: false, keep: 'orphaned', reason: `no sign of the session past the session ttl; ${describeWork(found)} stay` };
  return { merged: true, keepBranch: true, reason: 'unnamed, clean, and no sign of the session past the session ttl' };
}

// Age alone never frees a slot with unsaved work: only a proved merge does.
function idleWork(main, target, s, d) {
  if (!d.ageOnly) return d;
  const found = unsaved(s.dir, git(main, 'rev-parse', `${target}^{commit}`), { branch: s.lease.branch });
  return holdsWork(found) ? { merged: false, keep: 'orphaned', reason: `past the session ttl, but ${describeWork(found)} stay` } : d;
}

// A lapsed owner (no sign of life past its lease and the claim grace) frees a slot that holds nothing unsaved, unless a pull request still
// needs it: closed-unmerged slots keep their reason, and an open pull request's slot is freed only after `pushedFreeSeconds` (the commits are pushed). With unsaved work the slot stays, listed as orphaned.
function endedOwner(main, config, settings, target, s, d) {
  if (d.merged || !['not-merged', 'open-pr'].includes(d.keep)) return d;
  const owner = ownerOf(main, s.lease, { settings });
  // A pushed branch with an open pull request has its commits on the remote, so its slot is freed after a delay (a setting, 24h).
  const wait = d.keep === 'open-pr' ? config.pushedFreeSeconds : config.claimGraceSeconds;
  if (owner.state !== 'lapsed' || owner.ageSeconds < wait) return d;
  const found = unsaved(s.dir, git(main, 'rev-parse', `${target}^{commit}`));
  if (holdsWork(found)) return { merged: false, keep: 'orphaned', reason: `owner ended ${Math.round(owner.ageSeconds / 60)} min ago; ${describeWork(found)} stay` };
  return { merged: true, keepBranch: true, reason: `owner ended ${Math.round(owner.ageSeconds / 60)} min ago; work is pushed and clean${d.keep === 'open-pr' ? ` (${d.reason}; acquire resumes the branch)` : ''}` };
}

// Starts a reap that outlives this process, logging to <pool>/reap.log; returns at once.
export function reapInBackground(cwd, cli) {
  const main = mainCheckout(cwd);
  const fd = openLog(main, 'reap.log');
  spawn(process.execPath, [cli, 'pool', 'reap', '--sync'], { cwd, env: { ...process.env, GO_GETTER_POOL_LOG: '1' }, detached: true, stdio: ['ignore', fd, fd] }).unref();
}
