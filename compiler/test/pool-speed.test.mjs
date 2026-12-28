// WP17 (fast and bounded): nothing of unbounded length under the lock, a timeout on every git call, no output limit, few spawns.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withLock } from '../src/pool/lock.mjs';
import { poolFixture } from './helpers/pool-fixture.mjs';

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

// A `git` on the fixture's PATH that records each call in GIT_LOG and hangs on the subcommand named by GIT_HANG.
function shimGit(fx) {
  const file = path.join(fx.parent, 'bin', 'git');
  writeFileSync(file, `#!/bin/sh\n[ -n "$GIT_LOG" ] && echo "$PWD $1" >> "$GIT_LOG"\n[ -n "$GIT_HANG" ] && [ "$1" = "$GIT_HANG" ] && exec sleep 30\nexec ${realGit} "$@"\n`);
  chmodSync(file, 0o755);
}

const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
};

// A warm command that runs until the test lets it go (20 s at most).
function slowWarm(fx) {
  const flag = path.join(fx.parent, 'go');
  const command = `echo x >> ${flag}.started; i=0; while [ ! -e ${flag} ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done`;
  return { command, started: () => existsSync(`${flag}.started`), runs: () => readFileSync(`${flag}.started`, 'utf8').length / 2, release: () => writeFileSync(flag, '') };
}

function slowFixture() {
  const config = { size: 3, warm: 1 };
  const fx = poolFixture({ config });
  const warm = slowWarm(fx);
  const env = { GO_GETTER_POOL_CONFIG: JSON.stringify({ ...config, base: fx.base, warmCommand: warm.command }) };
  return { fx, warm, env };
}

test('acquire and status work while the warm command runs, and the warming slot is not handed out', async (t) => {
  const { fx, warm, env } = slowFixture();
  t.after(() => { warm.release(); fx.cleanup(); });
  const running = fx.start(['pool', 'warm', '--sync'], { env });
  await until(warm.started);
  const got = fx.run(['pool', 'acquire', '--branch', 'feat/a', '--json'], { env });
  assert.equal(got.code, 0, got.err);
  assert.equal(got.json().slot, 'pool-02', 'pool-01 is warming');
  const status = fx.run(['pool', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.err);
  assert.equal(status.json().slots[0].warming, true);
  assert.equal(status.json().available, 1, 'a warming slot cannot be handed out');
  const adopted = fx.run(['pool', 'adopt', 'pool-01', '--session', 's1'], { env });
  assert.equal(adopted.code, 1);
  assert.match(adopted.err, /warming/);
  const second = fx.run(['pool', 'warm', '--sync'], { env });
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /another warm is running/);
  assert.equal(warm.runs(), 1);
  warm.release();
  const done = await running;
  assert.equal(done.code, 0, done.err);
  assert.equal(fx.run(['pool', 'status', '--json'], { env }).json().slots[0].warming, undefined);
});

test('one reap at a time', async (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  withLock(fx.main, () => {
    const got = fx.pool('reap', '--sync');
    assert.equal(got.code, 0, got.err);
    assert.match(got.out, /another reap is running/);
  }, { name: 'reap' });
});

test('a hung git call times out', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  fx.freeSlot(1);
  shimGit(fx);
  const started = Date.now();
  const got = fx.run(['pool', 'acquire', '--branch', 'feat/a'], { env: { GIT_HANG: 'switch', GO_GETTER_POOL_GIT_TIMEOUT_MS: '1000' } });
  assert.equal(got.code, 1);
  assert.match(got.err, /git switch timed out after 1s/);
  assert.ok(Date.now() - started < 20000);
});

test('the lock error names the holder, its age and its command', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  withLock(fx.main, () => {
    assert.throws(() => withLock(fx.main, () => 'no', { waitMs: 100 }), new RegExp(`holds the lock.*pid ${process.pid}, held \\d+s, running "go-getter[^"]*"`));
  });
});

test('git and warm output over 1 MiB do not fail', (t) => {
  const config = { size: 1, warm: 1 };
  const fx = poolFixture({ config });
  t.after(() => fx.cleanup());
  const env = { GO_GETTER_POOL_CONFIG: JSON.stringify({ ...config, base: fx.base, warmCommand: 'head -c 3000000 /dev/zero' }) };
  const warmed = fx.run(['pool', 'warm', '--sync'], { env });
  assert.equal(warmed.code, 0, warmed.err);
  assert.doesNotMatch(warmed.err, /warm command failed/);
  const name = 'n'.repeat(200);
  for (let i = 0; i < 6000; i++) writeFileSync(path.join(fx.slot(1), `${name}-${i}`), '');
  const status = fx.run(['pool', 'status', '--json'], { env });
  assert.equal(status.code, 0, status.err);
  assert.equal(status.json().slots[0].reason, 'untracked-unknown');
});

test('at 30 slots with 25 claimed: few git calls, no slot but the one handed out is read, a free slot before a cold one', (t) => {
  const fx = poolFixture({ config: { size: 30 } });
  t.after(() => fx.cleanup());
  for (let n = 1; n <= 25; n++) {
    fx.freeSlot(n);
    fx.writeLease(n, { branch: null, session: `s${n}`, claimedAt: new Date().toISOString() });
  }
  for (const n of [27, 28, 29]) fx.freeSlot(n);
  shimGit(fx);
  const log = path.join(fx.parent, 'git.log');
  const calls = (args) => {
    writeFileSync(log, '');
    const got = fx.run(args, { env: { GIT_LOG: log } });
    assert.equal(got.code, 0, got.err);
    return { got, lines: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };
  let started = Date.now();
  const status = calls(['pool', 'status']);
  t.diagnostic(`status: ${Date.now() - started} ms, ${status.lines.length} git calls`);
  assert.ok(status.lines.length < 60, `${status.lines.length} git calls for 30 slots`);
  started = Date.now();
  const acquired = calls(['pool', 'acquire', '--branch', 'feat/a', '--json']);
  t.diagnostic(`acquire of a warm slot: ${Date.now() - started} ms (with a local fetch), ${acquired.lines.length} git calls`);
  assert.equal(acquired.got.json().slot, 'pool-27');
  const others = acquired.lines.filter((l) => l.startsWith(`${fx.slots}${path.sep}`) && !l.startsWith(`${fx.slot(27)} `));
  assert.deepEqual(others, [], 'git calls in slots that were not handed out');
  assert.ok(acquired.lines.filter((l) => l.endsWith(' status')).length <= 1, 'more than one git status');
});

function claimedBranches(fx, count) {
  for (let n = 1; n <= count; n++) {
    const dir = fx.freeSlot(n);
    fx.git(dir, 'switch', '-q', '-c', `feat/b${n}`);
    const sha = fx.commit(dir, `f${n}.txt`, `${n}\n`);
    fx.git(dir, 'push', '-q', '-u', 'origin', `feat/b${n}`);
    // A day old: the owner reads as lapsed, so a proved merge frees the slot.
    fx.writeLease(n, { branch: `feat/b${n}`, claimedAt: new Date(Date.now() - 86400e3).toISOString() });
    fx.setPrs([...prs(fx), { number: n, head: `feat/b${n}`, state: 'MERGED', headRefOid: sha, mergedAt: new Date().toISOString() }]);
  }
}
const ghState = (fx) => JSON.parse(readFileSync(path.join(fx.parent, 'gh-state.json'), 'utf8'));
const prs = (fx) => ghState(fx).prs;
const lists = (fx) => (ghState(fx).calls ?? []).filter((c) => c[0] === 'pr' && c[1] === 'list');

test('reap asks about the pull requests in one query', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  claimedBranches(fx, 3);
  const got = fx.pool('reap', '--sync', '--dry-run', '--json');
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(got.json().map((r) => r.reason), Array(3).fill('pull request merged'));
  assert.equal(lists(fx).length, 1);
});

test('a truncated batch is completed branch by branch, and a branch it cannot account for is kept', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  claimedBranches(fx, 3);
  const env = { GO_GETTER_POOL_PR_LIMIT: '1' };
  const got = fx.run(['pool', 'reap', '--sync', '--dry-run', '--json'], { env });
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(got.json().map((r) => r.reason), Array(3).fill('pull request merged'));
  assert.equal(lists(fx).length, 4);
  fx.setGhHosts(['example.test']);
  fx.git(fx.main, 'remote', 'set-url', 'origin', 'https://example.test/o/r.git');
  fx.git(fx.main, 'config', `url.${fx.origin}.insteadOf`, 'https://example.test/o/r.git');
  const down = fx.run(['pool', 'reap', '--sync', '--dry-run', '--json'], { env: { GH_FAKE_FAIL: '1' } });
  assert.equal(down.code, 0, down.err);
  assert.deepEqual(down.json().map((r) => r.keep), ['unknown-pr', 'unknown-pr', 'unknown-pr']);
});

test('the background logs carry timestamps', async (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  const got = fx.pool('reap');
  assert.equal(got.code, 0, got.err);
  const file = path.join(fx.main, '.go-getter', 'pool', 'reap.log');
  await until(() => existsSync(file) && readFileSync(file, 'utf8').includes('\n'));
  assert.match(readFileSync(file, 'utf8'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /);
});
