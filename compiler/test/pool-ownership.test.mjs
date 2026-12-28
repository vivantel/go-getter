// WP14 of the worktree-pool plan: one owner per slot.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
delete process.env.GO_GETTER_SESSION;
const HOUR = 3600e3;
const at = (ms) => ({ GO_GETTER_CLOCK_OFFSET_MS: String(ms) });
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const reap = (env = {}) => ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: { ...at(5 * HOUR), ...env } })).json();
const slotState = (n) => ok(fx.pool('status', '--json')).json().slots[n - 1];
const resume = (session, env = {}) => fx.run(['worktree', 'new', 'task', ...(session ? ['--session', session] : [])], { env });

test('a live slot is refused to a second session and returned to its owner', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  const second = resume('s-two');
  assert.notEqual(second.code, 0, second.out);
  assert.match(second.err, /pool-01.*another session/);
  assert.match(ok(resume('s-one')).out, /already exists/);
  assert.notEqual(resume().code, 0); // the slot names a session: a caller with none is not it
  assert.equal(fx.readLease(1).session, 's-one');
});

test('a lapsed slot resumed by another session becomes that session\'s', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  ok(resume('s-two', at(5 * HOUR)));
  assert.equal(fx.readLease(1).session, 's-two');
  const back = resume('s-one', at(5 * HOUR));
  assert.notEqual(back.code, 0, back.out);
});

const patchLease = (n, patch) => writeFileSync(fx.leaseFile(n), JSON.stringify({ ...fx.readLease(n), ...patch }));

test('a live slot whose session a tool call recorded is refused too, and the refusal names the fix', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  patchLease(1, { sessionFrom: 'call' });
  const second = resume('s-two');
  assert.notEqual(second.code, 0, second.out);
  assert.match(second.err, /pool-01.*another session.*s-one/);
  assert.match(second.err, /go-getter pool release pool-01/);
  assert.equal(fx.readLease(1).session, 's-one');
});

test('a session that comes back after its end drops the ended mark, so no other session takes its slot', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  fx.write(fx.slot(1), 'wip.txt');
  ok(fx.pool('end-session', 's-one'));
  assert.ok(fx.readLease(1).ended);
  ok(fx.run(['hook', 'pre-tool', '--host', 'claude-code', '--project', fx.main], { input: JSON.stringify({ session_id: 's-one', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: fx.main }) }));
  assert.equal(fx.readLease(1).ended, undefined);
  rmSync(path.join(fx.slot(1), 'wip.txt'));
  const second = resume('s-two');
  assert.notEqual(second.code, 0, second.out);
});

test('an ended lease is taken over while its heartbeat is still fresh', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  patchLease(1, { ended: new Date().toISOString() });
  ok(resume('s-two'));
  const lease = fx.readLease(1);
  assert.deepEqual([lease.session, lease.ended], ['s-two', undefined]);
});

test('a lapsed slot resumed with no id gets a heartbeat and drops the old session', () => {
  fx = poolFixture();
  ok(resume('s-one'));
  ok(resume(null, at(5 * HOUR)));
  assert.equal(reap()[0].action, 'keep');
  assert.equal(fx.readLease(1).session, null);
});

test('a takeover records the new worker', () => {
  fx = poolFixture();
  ok(resume('s-one', { GO_GETTER_WORKER: 'first' }));
  ok(resume('s-two', { ...at(5 * HOUR), GO_GETTER_WORKER: 'second', GO_GETTER_WORKER_KIND: 'human' }));
  const lease = fx.readLease(1);
  assert.deepEqual([lease.worker, lease.workerKind], ['second', 'human']);
});

// Holds the pool lock while `during` runs, so callers started there queue up behind it.
async function underLock(during) {
  const lock = path.join(fx.main, '.git', 'go-getter-worktree.lock');
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid: process.pid, start: null }));
  try {
    return await during(() => new Promise((r) => setTimeout(r, 3000)));
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
const startResume = (session) => fx.start(['worktree', 'new', 'task', '--session', session], { env: at(5 * HOUR) });

test('two sessions resuming a lapsed slot at once: one gets it', async () => {
  fx = poolFixture();
  ok(resume('s-one'));
  const both = await underLock(async (arrive) => {
    const started = [startResume('s-two'), startResume('s-three')];
    await arrive();
    return started;
  });
  const results = await Promise.all(both);
  assert.equal(results.filter((r) => r.code === 0).length, 1, results.map((r) => r.out + r.err).join('\n'));
});

test('a slot released while a resume waits is claimed again, not handed back unclaimed', async () => {
  fx = poolFixture();
  ok(resume('s-one'));
  const { waiting } = await underLock(async (arrive) => {
    const started = startResume('s-two');
    await arrive();
    rmSync(fx.leaseFile(1));
    fx.git(fx.slot(1), 'checkout', '-q', '--detach');
    return { waiting: started };
  });
  const r = await waiting;
  assert.equal(r.code, 0, r.err);
  assert.equal(fx.readLease(1)?.session, 's-two');
});

test('a slot with a corrupt lease reads as unmanaged, never free, and can be released', () => {
  fx = poolFixture();
  fx.freeSlot(1);
  for (const n of [1, 2]) { // with a directory, and without
    fx.writeLease(n, { branch: 'feat/x' });
    writeFileSync(fx.leaseFile(n), '{"version": 1, "bran');
    const s = slotState(n);
    assert.deepEqual([s.state, s.reason], ['unmanaged', 'corrupt-lease']);
  }
  assert.equal(ok(fx.pool('acquire', '--session', 's', '--json')).json().slot, 'pool-03');
  for (const n of [1, 2]) ok(fx.pool('release', `pool-0${n}`));
  assert.deepEqual([slotState(1).state, slotState(2).state], ['free', 'cold']);
});

test('a slot whose rev-list fails reads as unmanaged, never free', () => {
  fx = poolFixture();
  const dir = fx.freeSlot(1);
  const lost = fx.commit(dir, 'one.txt', '1\n');
  fx.commit(dir, 'two.txt', '2\n');
  rmSync(path.join(fx.main, '.git', 'objects', lost.slice(0, 2), lost.slice(2)), { force: true });
  const s = slotState(1);
  assert.deepEqual([s.state, s.reason], ['unmanaged', 'rev-list-failed']);
});

// A pushed, clean slot whose owner lapsed; origin is a github.com URL, rewritten to the local bare repository for git itself.
function lapsedOnForge() {
  fx = poolFixture();
  const url = 'https://github.com/acme/app.git';
  fx.git(fx.main, 'config', 'remote.origin.url', url);
  fx.git(fx.main, 'config', `url.${fx.origin}.insteadOf`, url);
  const dir = fx.freeSlot(1);
  fx.git(dir, 'switch', '-qc', 'feat/pushed');
  fx.commit(dir, 'p.txt', 'p\n', 'feat: pushed');
  fx.git(dir, 'push', '-q', 'origin', 'feat/pushed');
  fx.writeLease(1, { branch: 'feat/pushed' });
  return dir;
}

test('an unknown pull request state keeps a lapsed slot', () => {
  const dir = lapsedOnForge();
  const r = reap({ GH_FAKE_FAIL: '1' })[0];
  assert.deepEqual([r.action, r.keep], ['keep', 'unknown-pr']);
  assert.ok(existsSync(path.join(dir, 'p.txt')));
  assert.ok(fx.readLease(1));
  assert.equal(reap()[0].action, 'freed'); // gh answers: no pull request, pushed and clean
});

test('a GH_HOST origin, or one gh holds a token for, is a forge: an unknown state keeps the slot', () => {
  lapsedOnForge();
  const url = 'https://git.example.com/acme/app.git';
  fx.git(fx.main, 'config', 'remote.origin.url', url);
  fx.git(fx.main, 'config', `url.${fx.origin}.insteadOf`, url);
  const down = { GH_FAKE_FAIL: '1', GH_HOST: '' };
  assert.equal(reap({ ...down, GH_HOST: 'git.example.com' })[0].keep, 'unknown-pr');
  fx.setGhHosts(['git.example.com']);
  assert.equal(reap(down)[0].keep, 'unknown-pr');
  fx.setGhHosts([]);
  assert.equal(reap(down)[0].action, 'freed'); // no such forge: today's rule
});
