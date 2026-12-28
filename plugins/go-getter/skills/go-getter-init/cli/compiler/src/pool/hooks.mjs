// The pool's session hooks (guardrail release-the-slot-when-work-is-done): session start gives an unnamed slot (when `pool-only` is set) and
// starts a reap and a warm top-up detached; session end frees the session's finished slot and says what it did. Neither blocks, neither throws.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { poolConfig } from './config.mjs';
import { reapInBackground } from './reap.mjs';
import { inheritCleared, markCleared } from './clear.mjs';
import { forgetPools, heldPools, rememberPools } from './held.mjs';
import { beat, endFailedAll, endSession, homeOf, recordEnd, resume, slotOf } from './session.mjs';
import { openLog } from './lease.mjs';
import { acquire, claimsNote } from './slots.mjs';
import { mainCheckout, poolStatus } from './state.mjs';
import { warmInBackground } from './warm.mjs';

const cliPath = () => fileURLToPath(new URL('../../bin/go-getter.mjs', import.meta.url));
const background = (env = process.env) => !(env.GO_GETTER_TEST_MODE === '1' && env.GO_GETTER_POOL_NO_BG === '1');

// Text for the session's context, or ''. `cwd` is where the session started.
export function poolSessionStart(cwd, payload = {}, env = process.env, { home = cwd } = {}) {
  const session = payload.session_id ?? payload.sessionId ?? payload.conversation_id;
  // Before anything looks for the session's slot; the session may also have started where there is no pool.
  if (session && payload.source === 'clear') takeOverCleared(cwd, home, session, env);
  let main;
  let config;
  try {
    main = mainCheckout(cwd);
    config = poolConfig(main, env);
  } catch {
    return '';
  }
  if (!config.enabled) return '';
  const lines = [];
  if (session) {
    try { resume(main, session); } catch { /* reap sees the next heartbeat */ }
    // Beaten before the reap below starts: a resumed session's slot may have been silent past the session ttl.
    try { beat(cwd, payload, { home }); } catch { /* the first tool call beats again */ }
  }
  if (config.only && session && !slotOf(cwd)) {
    try {
      const held = poolStatus(main).slots.find((s) => s.state === 'claimed' && s.lease?.session === session && s.lease.sessionFrom !== 'call');
      const got = held ? { path: held.dir, slot: held.slot } : acquire(main, { session, wait: false });
      lines.push(`go-getter pool: this checkout is read-only for work; your slot is ${got.path}. Edit and run commands there (cd ${got.path}); name its branch with \`go-getter pool name <type/slug>\`.`);
    } catch (err) {
      lines.push(`go-getter pool: no slot for this session (${String(err.message).split('\n')[0]}); run \`go-getter pool status\`.`);
    }
  }
  if (background(env)) {
    for (const start of [reapInBackground, warmInBackground]) {
      try { start(main, cliPath()); } catch { /* best effort */ }
    }
  }
  return lines.join('\n');
}

// Outlives the hook, in a process group of its own. It takes only the slots still marked: a session that came back keeps them.
function endInBackground(main, session) {
  const fd = openLog(main, 'end.log');
  spawn(process.execPath, [cliPath(), 'pool', 'end-session', session, '--marked'], { cwd: main, env: { ...process.env, GO_GETTER_POOL_LOG: '1' }, detached: true, stdio: ['ignore', fd, fd] }).unref();
}

// Kept beside the sessions' own lists of pools (no host gives a session this id): where the sessions that were cleared held claims.
const CLEARED = '.cleared';

const enabled = (main, env) => {
  try {
    const config = poolConfig(main, env);
    return config.enabled ? config : null;
  } catch {
    return null;
  }
};

function leaveCleared(cwd, home, session, env) {
  const from = homeOf(home);
  const pools = [...new Set([homeOf(cwd), from, ...heldPools(from, session)].filter(Boolean))];
  for (const main of pools) {
    const config = enabled(main, env);
    try { if (config) markCleared(main, config, session); } catch { /* best effort: the claim then lapses as before */ }
  }
  rememberPools(from, CLEARED, pools);
}

function takeOverCleared(cwd, home, session, env) {
  const here = homeOf(cwd);
  const from = homeOf(home);
  const left = heldPools(from, CLEARED);
  for (const main of new Set([here, from, ...left].filter(Boolean))) {
    const config = enabled(main, env);
    try { if (config) inheritCleared(main, config, { cwd, session, takeEmpty: main === here && config.only }); } catch { /* best effort: a further slot is taken */ }
  }
  rememberPools(from, session, left);
}

// What the session end did, for the host's log: { action, slot?, line }, or null when the pool is off or the session held nothing.
// The session's slots are looked for where the session is, where it started (`home`) and in every other repository it worked in.
export function poolSessionEnd(cwd, payload = {}, env = process.env, { home = cwd } = {}) {
  const session = payload.session_id ?? payload.sessionId ?? payload.conversation_id;
  if (!session) return null;
  // A cleared or switched session goes on in the same terminal, with its shell and maybe work in the slot: nothing has ended for the
  // pool. A switched one can come back to its claim; a cleared one cannot, so its claims are marked for the session that follows.
  if (payload.reason === 'clear') leaveCleared(cwd, home, session, env);
  if (payload.reason === 'clear' || payload.reason === 'resume') return null;
  const from = homeOf(home);
  const pools = new Set([homeOf(cwd), from, ...heldPools(from, session)].filter(Boolean));
  const ended = [...pools].map((main) => endPool(main, session, env)).filter(Boolean);
  forgetPools(from, session); // a failed end is marked in its own pool, which retries it
  if (!ended.length) return null;
  if (ended.length === 1) return ended[0];
  return { ...ended[0], slots: ended.flatMap((r) => r.slots), line: ended.map((r) => r.line).join('\n') };
}

function endPool(main, session, env) {
  try {
    if (!poolConfig(main, env).enabled) return null;
  } catch {
    return null;
  }
  let r;
  try {
    // The host cuts a session end off after a second or two: record it, and leave the git work to a process it does not wait for.
    const slots = recordEnd(main, session);
    if (env.GO_GETTER_TEST_MODE === '1' && env.GO_GETTER_POOL_CRASH === 'end-recorded') process.exit(99);
    if (slots.length && background(env)) {
      endInBackground(main, session);
      return { session, action: 'pending', slots: slots.map((slot) => ({ slot })), line: `go-getter pool: ${slots.join(', ')}: the session end is recorded and runs in the background (log: .go-getter/pool/end.log)` };
    }
    r = endSession(main, session, { wait: false });
  } catch (err) {
    const slots = endFailedAll(main, session, err);
    r = slots.length ? { ...slots[0], slots } : { action: 'failed', reason: String(err.message).split('\n')[0], slots };
  }
  if (r.action === 'none') return null;
  if (!r.slots.length) return { ...r, line: `go-getter pool: the session end failed (${r.reason})` };
  const say = (x) => `${x.slot} (lease ${x.leaseBranch ?? 'none'}, HEAD ${x.head ?? 'missing'}, ${x.clean ? 'clean' : 'unsaved'}, ${x.pushed ? 'pushed' : 'unpushed'})`;
  const lines = r.slots.map((x) => {
    if (x.action === 'failed') return `go-getter pool: ${x.slot} could not be released (${x.reason})`;
    const moved = x.leaseBranch && x.head !== x.leaseBranch;
    if (x.action === 'freed') return `go-getter pool: ${x.slot} was finished and is released${moved ? `; HEAD had left its lease: ${say(x)}` : ''}${claimsNote(x.claims)}`;
    return `go-getter pool: slots still held: ${say(x)}; kept (${x.reason}); it shows as orphaned in \`go-getter pool status\``;
  });
  return { ...r, line: lines.join('\n') };
}
