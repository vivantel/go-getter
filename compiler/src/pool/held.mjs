// The other repositories a session has worked in: a session end names no path, so without this the slots it holds elsewhere are never
// found. Kept in the repository the session started in, under its own pool directory (no user-level state), and only where go-getter
// state is already there.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolRoot } from './lease.mjs';

const file = (home, session) => path.join(poolRoot(home), 'sessions', encodeURIComponent(session));

export function heldPools(home, session) {
  if (!home || !session) return [];
  try {
    const mains = JSON.parse(readFileSync(file(home, session), 'utf8'));
    return Array.isArray(mains) ? mains.filter((m) => typeof m === 'string') : [];
  } catch {
    return [];
  }
}

// Best effort: a lost entry is written again by the session's next call there.
export function rememberPools(home, session, mains) {
  if (!home || !session || !existsSync(path.join(home, '.go-getter'))) return;
  const known = heldPools(home, session);
  const added = mains.filter((m) => m !== home && !known.includes(m));
  if (!added.length) return;
  const target = file(home, session);
  mkdirSync(path.dirname(target), { recursive: true });
  const ignore = path.join(poolRoot(home), '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify([...known, ...added]));
  renameSync(tmp, target);
}

export function forgetPools(home, session) {
  if (home && session) rmSync(file(home, session), { force: true });
}
