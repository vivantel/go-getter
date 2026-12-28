// Who may release a slot, what a bare `release` means, and release after a squash merge (review of the pool, GUI-7, GUI-8, CMP-1).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const host = (id, more = {}) => ({ env: { CLAUDE_CODE_SESSION_ID: id, ...more } });
const claim = () => ok(fx.run(['pool', 'acquire', '--branch', 'feat/task'], host('A')));
const release = (args = [], opts = {}) => fx.run(['pool', 'release', ...args], opts);

test('another session does not release a live slot, unless it names the branch or forces it', () => {
  fx = poolFixture();
  claim();
  for (const opts of [host('B'), {}]) {
    const r = release(['pool-01'], opts);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /pool-01 is held by another session that is alive.*--expect feat\/task/);
    assert.ok(fx.readLease(1));
  }
  ok(release(['pool-01', '--expect', 'feat/task'], host('B')));
  claim();
  ok(release(['pool-01', '--force'], host('B')));
});

test('its own session releases it, and anybody does once the owner lapsed', () => {
  fx = poolFixture();
  claim();
  ok(release(['pool-01'], host('A')));
  claim();
  ok(release(['pool-01'], host('B', { GO_GETTER_CLOCK_OFFSET_MS: String(5 * 3600e3) })));
});

test('a bare release frees the slot it is run in, and is a usage error elsewhere', () => {
  fx = poolFixture();
  claim();
  const outside = release([], host('A'));
  assert.equal(outside.code, 2, outside.err);
  const inside = ok(release([], { ...host('A'), cwd: fx.slot(1) }));
  assert.match(inside.out, /released pool-01/);
  assert.equal(fx.readLease(1), null);
});

function squashMergedAndPruned() {
  claim();
  const dir = fx.slot(1);
  fx.commit(dir, 'a.txt', 'a\n');
  fx.git(dir, 'push', '-q', '-u', 'origin', 'feat/task');
  fx.squashOntoBase('feat/task');
  fx.git(fx.main, 'push', '-q', 'origin', '--delete', 'feat/task');
  fx.git(fx.main, 'fetch', '-q', '--prune', 'origin');
  return dir;
}

test('release accepts a squash-merged branch whose remote branch is gone', () => {
  fx = poolFixture();
  squashMergedAndPruned();
  ok(release(['pool-01', '--expect', 'feat/task'], host('A')));
  assert.equal(fx.readLease(1), null);
  assert.ok(fx.git(fx.main, 'branch', '--list', 'feat/task'), 'release never deletes a branch');
});

test('release accepts a head that a merged pull request holds, when its patch no longer matches', () => {
  fx = poolFixture();
  claim();
  const head = fx.commit(fx.slot(1), 'a.txt', 'a\n');
  fx.setPrs([{ number: 7, head: 'feat/task', state: 'MERGED', headRefOid: head, mergedAt: '2026-12-01T00:00:00Z' }]);
  ok(release(['pool-01'], host('A')));
});

test('a commit after the squash merge, or an uncommitted file, is still refused', () => {
  fx = poolFixture();
  const dir = squashMergedAndPruned();
  fx.write(dir, 'wip.txt');
  assert.equal(release(['pool-01'], host('A')).code, 1);
  fx.commit(dir, 'b.txt', 'b\n');
  const r = release(['pool-01'], host('A'));
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /exists nowhere else/);
});
