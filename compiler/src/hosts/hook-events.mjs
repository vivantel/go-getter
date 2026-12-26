import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Hook-config editing shared by apply and the host adapters: go-getter's own entries are replaced, everything else kept.
export const RUNNER = '.go-getter/bin/go-getter';
// Recognises go-getter's hook entries in both command shapes (the old relative `sh <runner> hook` and the walk-up one that quotes the path).
const HOOK_TAG = new RegExp(`${RUNNER.replaceAll('.', '\\.')}(\\\\")? hook`);

// True when the project's hook file exists and carries go-getter's pre-tool hook (the test `doctor` and the hosts-block-pre-tool check share).
export function hasPreToolHook(project, file) {
  const text = existsSync(path.join(project, file)) ? readFileSync(path.join(project, file), 'utf8') : '';
  return text.includes(RUNNER) && /hook pre-tool/.test(text);
}

const isOurs = (h) => HOOK_TAG.test(JSON.stringify(h));

// A group of hooks may hold the user's own beside go-getter's: only go-getter's leave it, and an emptied group goes.
function withoutOurs(x) {
  if (!isOurs(x)) return [x];
  if (!Array.isArray(x?.hooks)) return [];
  const hooks = x.hooks.filter((h) => !isOurs(h));
  return hooks.length && hooks.length < x.hooks.length ? [{ ...x, hooks }] : [];
}

// A list as the user wrote it: a group that mixes their hooks with go-getter's counts as theirs without go-getter's, so what
// is left of it after a rewrite is never recorded as go-getter's own.
export const userView = (list) => list.flatMap((x) => (Array.isArray(x?.hooks) && x.hooks.some((h) => !isOurs(h)) && isOurs(x) ? withoutOurs(x) : [x]));

// Replace go-getter's entry in an event list (or remove it when entry is null), keeping everything else.
export function upsert(list, entry) {
  const kept = (list ?? []).flatMap(withoutOurs);
  return entry ? [...kept, entry] : kept;
}

export function setEvent(obj, keys, entry) {
  const out = structuredClone(obj);
  let node = out;
  for (const k of keys.slice(0, -1)) node = node[k] ??= {};
  const last = keys[keys.length - 1];
  const next = upsert(node[last], entry);
  if (next.length) node[last] = next;
  else delete node[last];
  return out;
}
