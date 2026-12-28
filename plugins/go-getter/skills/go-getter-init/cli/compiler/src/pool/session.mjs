// Sessions and heartbeats of pool slots: `name` turns an unnamed session slot into a branch, `end-session` frees a finished slot, and
// `touch` (run after every go-getter verb, like the claim renewal) records that the owner is alive.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { commandWords, unwrapWords } from '../shell.mjs';
import { clockNow } from '../work/ops.mjs';
import { poolConfig } from './config.mjs';
import { isWriteTool, stripShellKeywords, writePaths } from './gate.mjs';
import { clearEndFailed, endFailedSlots, leaseDir, markEndFailed, readEndFailed, readLease, updateLease, commandIn } from './lease.mjs';
import { withLock } from './lock.mjs';
import { withReleases } from './project.mjs';
import { heldPools, rememberPools } from './held.mjs';
import { backup, describeWork, free, holdsWork, opNote, unsaved } from './slots.mjs';
import { baseRef, mainCheckout, slotDir, slotName, slotNumbers, slotsRoot } from './state.mjs';
import { git } from './git.mjs';

const real = (p) => { try { return realpathSync(p); } catch { return p; } };
// The same for a path that may not exist yet: its nearest existing parent is resolved.
const realish = (p) => {
  try {
    return realpathSync(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realish(up), path.basename(p));
  }
};
export const homeOf = (dir) => { try { return mainCheckout(dir); } catch { return null; } };

// The pool slot a directory is in, or null.
export function slotOf(cwd) {
  let top;
  try { top = real(git(cwd, 'rev-parse', '--show-toplevel')); } catch { return null; }
  const main = mainCheckout(top);
  const rel = path.relative(real(slotsRoot(main)), top);
  return /^pool-\d+$/.test(rel) ? { main, slot: rel, dir: top } : null;
}

// Marks the lease of the slot `cwd` is in as alive. Best effort, at most one write per minute, never waits for the lock.
export function touch(cwd) {
  const at = slotOf(cwd);
  if (!at) return false;
  const lease = readLease(at.main, at.slot);
  const now = clockNow();
  if (!lease || (lease.heartbeatAt && now - Date.parse(lease.heartbeatAt) < 60000)) return false;
  try {
    return withLock(at.main, () => updateLease(at.main, at.slot, { heartbeatAt: now.toISOString() }), { waitMs: 300 });
  } catch {
    return false;
  }
}

// Where one tool call acts: `ran`, the directories it runs in or files it writes, and `named`, every other path it mentions.
function placesOfCall(cwd, payload) {
  const input = payload.tool_input ?? payload.toolInput ?? {};
  const tool = payload.tool_name ?? payload.toolName;
  const raw = input.command ?? input.cmd;
  const command = Array.isArray(raw) ? raw.join(' ') : raw;
  const named = writePaths(input).map((p) => path.resolve(cwd, p));
  const ran = isWriteTool(tool) ? [cwd, ...named] : [];
  if (typeof command !== 'string' || isWriteTool(tool)) return { ran, named };
  let here = path.resolve(cwd);
  ran.push(here);
  for (const words of commandWords(command) ?? []) {
    const eff = stripShellKeywords(unwrapWords(words));
    if (!eff.length) continue;
    if (eff[0] === 'cd' || eff[0] === 'pushd') {
      const to = eff.slice(1).find((a) => !a.startsWith('-'));
      if (to) ran.push((here = path.resolve(here, to)));
      continue;
    }
    const at = eff[0] === 'git' ? eff.indexOf('-C') : -1;
    if (at > 0 && eff[at + 1]) ran.push(path.resolve(here, eff[at + 1]));
    named.push(...eff.filter((w) => w.includes('/')).map((w) => path.resolve(here, w)));
  }
  return { ran, named };
}

// Any tool call is a sign of life (pre-tool hook): it beats every slot its session holds, and every slot its directory, `cd` target or
// file paths are in. A call that runs or writes in a slot whose lease names no session records its own (`record`, off when denied),
// marked `sessionFrom: 'call'`: it may be a bystander's, so it never owns the slot (no session end or `acquire` acts on it).
// Best effort, at most one write per slot and minute, never waits for the lock.
// `home` is where the session started: it remembers the other repositories whose slots the session holds.
export function beat(cwd, payload, { record = true, home: from = cwd } = {}) {
  const session = payload.session_id ?? payload.sessionId ?? payload.conversation_id ?? null;
  const here = homeOf(cwd);
  const home = path.resolve(from) === path.resolve(cwd) ? here : homeOf(from);
  const call = placesOfCall(cwd, payload);
  // A slot is always `<main>-wt/pool-NN`, so its repository reads from the path, with no git call.
  const elsewhere = [...call.ran, ...call.named].map((p) => /^(.*)-wt\/pool-\d+(?=\/|$)/.exec(realish(p))?.[1]);
  const pools = new Set([here, ...elsewhere, ...heldPools(home, session)].filter((m) => m && existsSync(leaseDir(m))));
  for (const main of pools) beatPool(main, cwd, call, session, record);
  // Lease files only: this runs on every tool call, so no pool settings are read for it.
  if (session) rememberPools(home, session, [...pools].filter((main) => main !== home && holdsLease(main, session)));
}

function beatPool(main, cwd, { ran, named }, session, record) {
  const root = real(slotsRoot(main));
  const slotsOf = (places) => new Set(places.map((p) => path.relative(root, realish(p)).split(path.sep)[0]));
  const acted = slotsOf(ran);
  const seen = slotsOf([cwd, ...ran, ...named]);
  const now = clockNow();
  for (const file of readdirSync(leaseDir(main))) {
    const slot = /^(pool-\d+)\.json$/.exec(file)?.[1];
    const lease = slot && readLease(main, slot);
    if (!lease || !(seen.has(slot) || (session && lease.session === session))) continue;
    // The session is back: its failed end is not retried.
    if ((session && lease.session === session) || acted.has(slot)) clearEndFailed(main, slot);
    const mine = record && session && !lease.session && acted.has(slot);
    // An owner that comes back after its end owns the slot again: left `ended`, another session could take it.
    const back = Boolean(session && lease.session === session && lease.ended);
    // A cleared session that is resumed takes its mark back.
    const unmark = Boolean(session && lease.session === session && lease.cleared);
    if (!mine && !back && !unmark && lease.heartbeatAt && now - Date.parse(lease.heartbeatAt) < 60000) continue;
    try {
      withLock(main, () => {
        // Read again under the lock: a session recorded since then stays.
        const record = mine && !readLease(main, slot)?.session;
        const returned = session && readLease(main, slot)?.session === session;
        updateLease(main, slot, { heartbeatAt: now.toISOString(), ...(returned && { ended: undefined, cleared: undefined, heirs: undefined }), ...(record && { session, sessionFrom: 'call' }) });
      }, { waitMs: 300 });
    } catch {
      // the next call beats again
    }
  }
}

// The session started or claimed again: a failed end of it is not retried.
export function resume(cwd, session) {
  const main = mainCheckout(cwd);
  for (const slot of endFailedSlots(main)) if (readEndFailed(main, slot)?.session === session) clearEndFailed(main, slot);
}

// The slots a session owns (a session recorded from a mere tool call does not own its slot).
const owned = (main, config, session) => slotNumbers(main, config).map(slotName).filter((slot) => {
  const lease = readLease(main, slot);
  return lease?.session === session && lease.sessionFrom !== 'call';
});

const holdsLease = (main, session) => readdirSync(leaseDir(main)).some((file) => readLease(main, /^(pool-\d+)\.json$/.exec(file)?.[1] ?? '')?.session === session);

// Records that ending `slot` failed, for `reap` to retry. No lock: a held lock may be why it failed.
function failedEnd(main, slot, session, err) {
  const error = String(err.stderr || err.message).trim().split('\n')[0];
  markEndFailed(main, slot, { session, claimedAt: readLease(main, slot)?.claimedAt, at: clockNow().toISOString(), error });
  return { session, slot, action: 'failed', reason: `${error}; reap retries it` };
}

// Writes down that the session ended, on each of its slots and before anything slow: a hook cut off after this leaves `reap` the work.
export function recordEnd(cwd, session) {
  const main = mainCheckout(cwd);
  const slots = owned(main, poolConfig(main), session);
  for (const slot of slots) markEndFailed(main, slot, { session, claimedAt: readLease(main, slot)?.claimedAt, at: clockNow().toISOString(), error: 'the session ended; not released yet' });
  return slots;
}

// The session end that could not even start (a held lock, no base): every slot of the session is marked for a retry.
export function endFailedAll(cwd, session, err) {
  const main = mainCheckout(cwd);
  return owned(main, poolConfig(main), session).map((slot) => failedEnd(main, slot, session, err));
}

// Gives the unnamed session slot a branch, started on the base.
export function name(cwd, branch, { slot } = {}) {
  const here = slotOf(cwd);
  const main = here?.main ?? mainCheckout(cwd);
  const target = slot ?? here?.slot;
  if (!target) throw new Error('pool name: run it inside a slot or give --slot <pool-NN>');
  const config = poolConfig(main);
  if (!new RegExp(config.branchPattern).test(branch)) throw new Error(`branch "${branch}" does not match the pool's branch pattern ${config.branchPattern}`);
  return withLock(main, () => {
    const lease = readLease(main, target);
    if (!lease) throw new Error(`${target} holds no lease`);
    if (lease.branch) throw new Error(`${target} is already named ${lease.branch}`);
    const dir = slotDir(main, target);
    git(dir, 'switch', '-q', '-c', branch);
    updateLease(main, target, { branch, tip: git(dir, 'rev-parse', 'HEAD') });
    return { slot: target, path: dir, branch };
  });
}

// The session ended. Frees each of its slots when that loses nothing: an unnamed slot with no changes, or a named one that is pushed and
// clean (whatever branch HEAD is on: the lease branch is never deleted). Otherwise the slot stays claimed and is marked `ended`, which
// `status` lists as orphaned. `force` with `doBackup` archives and frees. The top-level fields are the first slot's; `slots` lists all.
// A freed slot's entry carries `claims` when work claims were made from it (`releaseClaims`: expired ones released, live ones kept).
export function endSession(cwd, session, { backup: doBackup = false, retry = false, wait = true } = {}) {
  const main = mainCheckout(cwd);
  const config = poolConfig(main);
  return withReleases(main, config, (releases) => withLock(main, () => {
    // A retry takes only the slots still marked: a resume may have cleared them since.
    const names = owned(main, config, session).filter((slot) => !retry || readEndFailed(main, slot));
    if (!names.length) return { session, action: 'none', reason: 'no slot is held by this session', slots: [] };
    const baseSha = git(main, 'rev-parse', `${baseRef(main, config)}^{commit}`);
    const end = (slot) => {
      const busy = commandIn(main, slot);
      if (busy) return failedEnd(main, slot, session, new Error(`${slot} is ${busy}`)); // left alone; reap ends it later
      const lease = readLease(main, slot);
      const dir = slotDir(main, slot);
      let head = null;
      try { head = existsSync(dir) ? git(dir, 'branch', '--show-current') || 'detached' : null; } catch { /* unreadable */ }
      const found = existsSync(dir) ? unsaved(dir, baseSha) : { dirty: [], unpushed: [] };
      const detail = { slot, leaseBranch: lease.branch ?? null, head, clean: !found.dirty.length && !found.operations?.length, pushed: !found.unpushed.length };
      if (holdsWork(found)) {
        if (!doBackup) {
          updateLease(main, slot, { ended: clockNow().toISOString() });
          clearEndFailed(main, slot);
          return { session, ...detail, action: 'kept', reason: `owner ended; ${found.dirty.length} changed files and ${found.unpushed.length} unpushed commits${found.operations?.map((o) => `, ${opNote(o)}`).join('') ?? ''} stay in ${slot}` };
        }
        const saved = backup(main, slot, dir, baseSha, found);
        const kept = free(main, slot, lease, baseSha, { how: 'ended', releases });
        return { session, ...detail, action: 'freed', backup: saved, ...(kept.length && { claims: kept }) };
      }
      const claims = free(main, slot, lease, baseSha, { how: 'ended', releases });
      return { session, ...detail, action: 'freed', reason: lease.branch ? 'named, pushed and clean' : 'unnamed and clean', ...(claims.length && { claims }) };
    };
    // One slot that fails does not keep the session's others claimed.
    const results = names.map((slot) => {
      try {
        return end(slot);
      } catch (err) {
        return failedEnd(main, slot, session, err);
      }
    });
    return { ...results[0], slots: results };
  }), undefined, { wait });
}
