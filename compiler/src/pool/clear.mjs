// `/clear` ends a session and starts another in the same terminal. The end marks the session's claims and releases nothing; the start
// takes them up. Nothing tells which new session followed which old one, so a mark lasts a minute, and unsaved work moves only with
// the directory the new session is in. Should the start run before the end has marked, nothing is handed on.
import { existsSync } from 'node:fs';
import { clockNow } from '../work/ops.mjs';
import { commandIn, leaseDir, readLease, updateLease } from './lease.mjs';
import { withLock } from './lock.mjs';
import { slotOf } from './session.mjs';
import { holdsWork, tipNow, unsaved } from './slots.mjs';
import { baseRef, indexLock, slotDir, slotName, slotNumbers } from './state.mjs';
import { git } from './git.mjs';

const MARK_MS = 60000;

const claims = (main, config) => slotNumbers(main, config).map(slotName).map((slot) => ({ slot, dir: slotDir(main, slot), lease: readLease(main, slot) })).filter((c) => c.lease);
const owns = (lease, session) => lease.session === session && lease.sessionFrom !== 'call';

// The claims of the session that was cleared, its own and those it was about to take over.
export function markCleared(main, config, session) {
  if (!existsSync(leaseDir(main))) return;
  withLock(main, () => {
    const cleared = clockNow().toISOString();
    for (const { slot, lease } of claims(main, config)) if (owns(lease, session) || lease.heirs?.includes(session)) updateLease(main, slot, { cleared });
  }, { waitMs: 1000 });
}

// The session that started on a clear. The marked slot it is in becomes its own, whatever it holds. A marked named slot elsewhere
// stays where it is, and this session may resume it while it is clean, or release it. With `takeEmpty` and no slot yet, it is given
// a marked unnamed slot that holds nothing, instead of a further one.
export function inheritCleared(main, config, { cwd, session, takeEmpty }) {
  if (!existsSync(leaseDir(main))) return;
  withLock(main, () => {
    const now = clockNow();
    const marked = claims(main, config).filter((c) => c.lease.cleared && now - Date.parse(c.lease.cleared) < MARK_MS && !commandIn(main, c.slot));
    const give = ({ slot, dir }, more = {}) => updateLease(main, slot, { session, sessionFrom: undefined, heartbeatAt: now.toISOString(), ended: undefined, cleared: undefined, heirs: undefined, ...tipNow(dir), ...more });
    const here = slotOf(cwd);
    for (const c of marked) {
      if (here?.main === main && here.slot === c.slot) give(c);
      else if (c.lease.branch) updateLease(main, c.slot, { heirs: [...new Set([...(c.lease.heirs ?? []), session])] });
    }
    if (!takeEmpty || here || claims(main, config).some((c) => owns(c.lease, session))) return;
    const base = git(main, 'rev-parse', `${baseRef(main, config)}^{commit}`);
    const empty = marked.find((c) => !c.lease.branch && existsSync(c.dir) && !indexLock(c.dir) && !git(c.dir, 'branch', '--show-current') && !holdsWork(unsaved(c.dir, base)));
    if (!empty) return;
    git(empty.dir, 'checkout', '-q', '--detach', base);
    give(empty, { base, ...tipNow(empty.dir) });
  });
}
