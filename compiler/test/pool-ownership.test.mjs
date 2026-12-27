// WP14 of the worktree-pool plan: one owner per slot.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.match(ok(resume()).out, /already exists/); // no id to compare: as before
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
