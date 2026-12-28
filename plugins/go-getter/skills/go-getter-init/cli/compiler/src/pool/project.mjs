// The project's own commands (`pool-on-claim`, `pool-on-release`), run outside the lock with the slot in the environment. One detached
// runner process (`runner.mjs`) runs those queued by a go-getter and owns their time limit, so both outlive a caller that is
// killed. Their output goes to <pool>/hooks.log, and a failure is reported and never blocks the claim or the release. A slot with a
// command queued or running is marked (`releasing`, `claiming`) for as long as the runner lives; a releasing one is not handed out.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanGitEnv } from '../git-env.mjs';
import { clearBusy, markBusy, openLog, poolRoot, readLease } from './lease.mjs';
import { holder, holderAlive, startStamp } from './lock.mjs';
import { slotDir } from './state.mjs';

const TIMEOUT_MS = 120000;
const limit = (env = process.env) => (env.GO_GETTER_TEST_MODE === '1' && Number(env.GO_GETTER_POOL_HOOK_TIMEOUT_MS)) || TIMEOUT_MS;

export const warnDefault = (m) => console.error(`pool: ${m}`);

const epochOf = (lease) => lease?.epoch ?? (lease?.claimedAt ? Math.floor(Date.parse(lease.claimedAt) / 1000) : '');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const marks = { release: 'releasing', claim: 'claiming' };

function runHook(main, answer, command, { slot, lease, how = '', log }) {
  const fail = (why) => log(`${answer} failed for ${slot}: ${why} (output in .go-getter/pool/hooks.log)`);
  let fd;
  try {
    const dir = slotDir(main, slot);
    fd = openLog(main, 'hooks.log');
    const env = { ...cleanGitEnv(process.env), GO_GETTER_POOL_SLOT: slot, GO_GETTER_POOL_BRANCH: lease?.branch ?? '', GO_GETTER_POOL_EPOCH: String(epochOf(lease)), GO_GETTER_POOL_HOW: how };
    const ms = limit();
    // A process group of its own, so a timeout stops what the command started too. No pipes: nothing can hold the call open.
    const r = spawnSync('sh', ['-c', command], { cwd: existsSync(dir) ? dir : main, env, stdio: ['ignore', fd, fd], timeout: ms, killSignal: 'SIGKILL', detached: true });
    if (r.error?.code === 'ETIMEDOUT') {
      try { process.kill(-r.pid, 'SIGKILL'); } catch { /* the group is gone */ }
      fail(`timed out after ${ms / 1000}s`);
    } else if (r.error || r.status !== 0) fail(r.error?.message ?? (r.signal ? `stopped by ${r.signal}` : `exit ${r.status}`));
  } catch (err) {
    fail(String(err.message).split('\n')[0]);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A queue file is replaced whole, so the runner never reads half of one.
function save(file, queue) {
  writeFileSync(`${file}.tmp`, JSON.stringify(queue));
  renameSync(`${file}.tmp`, file);
}

// An exited child stays a zombie while its parent is blocked here: that one no longer runs.
function running(pid) {
  try {
    return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch {
    return holderAlive({ pid });
  }
}

let queues = 0;

// Commands collected under the lock, run by the runner after it: `fn(releases)` takes and leaves the lock itself. With `wait` the call
// returns when they have ended and reports their failures; without it (a host hook) it returns at once. `releases.warm` hands the
// runner the warm command of a claimed slot, for a caller that does not wait.
export function withReleases(main, config, fn, log = warnDefault, { wait = true } = {}) {
  const queue = { caller: holder(), go: false, wait, warm: null, jobs: [] };
  let file;
  let runner;
  const start = () => {
    if (runner) return;
    const dir = path.join(poolRoot(main), 'jobs');
    mkdirSync(dir, { recursive: true });
    file = path.join(dir, `${process.pid}-${Date.now()}-${queues++}.json`);
    save(file, queue);
    const fd = openLog(main, 'hooks.log');
    runner = spawn(process.execPath, [fileURLToPath(new URL('./runner.mjs', import.meta.url)), main, file], { cwd: main, detached: true, stdio: ['ignore', fd, fd] });
    runner.on('error', (err) => log(`the pool's commands were not run: ${err.message}`));
    runner.unref();
    closeSync(fd);
  };
  const add = (kind, slot, lease, how) => {
    start();
    markBusy(main, marks[kind], slot, { pid: runner.pid, start: startStamp(runner.pid) });
    queue.jobs.push({ kind, slot, lease, how });
    save(file, queue);
  };
  const releases = {
    add(slot, lease, how) { if (config.onRelease) add('release', slot, lease, how); },
    claim(slot, lease) { if (config.onClaim) add('claim', slot, lease); },
    warm(slot) {
      start();
      queue.warm = slot;
      save(file, queue);
    },
  };
  try {
    return fn(releases);
  } finally {
    if (runner?.pid) {
      save(file, { ...queue, go: true });
      if (wait) {
        const done = `${file}.done`;
        const deadline = Date.now() + queue.jobs.length * (limit() + 5000) + 10000; // where /proc cannot tell a zombie
        while (!existsSync(done) && running(runner.pid) && Date.now() < deadline) sleep(20);
        try {
          for (const message of JSON.parse(readFileSync(done, 'utf8'))) log(message);
          rmSync(done, { force: true });
        } catch {
          log('the pool\'s commands did not report back (see .go-getter/pool/hooks.log)');
        }
      }
    }
  }
}

// The runner: waits until its caller has left the lock (or is gone), then runs the queued commands in order. `warm(slot, log)` runs last.
export function runQueued(main, config, file, warm) {
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  let queue = read();
  while (!queue.go && holderAlive(queue.caller)) {
    sleep(20);
    queue = read();
  }
  queue = read(); // the caller may have saved `go` just before it exited
  const messages = [];
  const log = (m) => {
    messages.push(m);
    warnDefault(m);
  };
  for (const { kind, slot, lease, how } of queue.jobs) {
    try {
      // A caller killed before it dropped (or wrote) the lease: the slot was never freed (or claimed).
      const held = readLease(main, slot)?.claimedAt === lease?.claimedAt;
      if (!queue.go && held === (kind === 'release')) continue;
      const [answer, command] = kind === 'release' ? ['pool-on-release', config.onRelease] : ['pool-on-claim', config.onClaim];
      if (command) runHook(main, answer, command, { slot, lease, how, log });
    } finally {
      clearBusy(main, marks[kind], slot);
    }
  }
  if (queue.wait && holderAlive(queue.caller)) save(`${file}.done`, messages); // nobody reads it otherwise
  rmSync(file, { force: true });
  if (queue.warm) warm(queue.warm, log);
}
