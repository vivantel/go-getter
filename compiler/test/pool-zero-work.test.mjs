// A branch with no commits of its own proves no merge, and a slot whose HEAD left its lease and holds work is kept (review of the pool,
// ADV-3 and CMP-12).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const reap = (hours) => ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: { GO_GETTER_CLOCK_OFFSET_MS: String(hours * 3600e3) } })).json()[0];
const acquire = () => ok(fx.pool('acquire', '--branch', 'feat/task', '--session', 'A'));
const advanceBase = (file = 'other.txt') => {
  fx.commit(fx.main, file, 'o\n', 'feat: other');
  fx.git(fx.main, 'push', '-q', 'origin', 'HEAD:main');
};
function assertKept(dir, file) {
  const soon = reap(2);
  assert.equal(soon.action, 'keep', JSON.stringify(soon));
  const late = reap(48);
  assert.equal(late.action, 'keep', JSON.stringify(late));
  assert.equal(late.keep, 'orphaned');
  assert.ok(existsSync(path.join(dir, file)), 'the uncommitted file stays in the slot');
  assert.ok(fx.git(fx.main, 'branch', '--list', 'feat/task'), 'the branch stays');
}

test('a branch left behind with no commits, resumed after the base moved, is not merged', () => {
  fx = poolFixture();
  acquire();
  ok(fx.pool('release', 'pool-01', '--expect', 'feat/task'));
  advanceBase();
  acquire();
  fx.write(fx.slot(1), 'wip.js');
  assertKept(fx.slot(1), 'wip.js');
});

test('a fresh claim fast-forwarded to an advanced base is not merged', () => {
  fx = poolFixture();
  acquire();
  advanceBase();
  fx.git(fx.slot(1), 'fetch', '-q', 'origin');
  fx.git(fx.slot(1), 'merge', '-q', '--ff-only', 'origin/main');
  fx.write(fx.slot(1), 'wip.js');
  assertKept(fx.slot(1), 'wip.js');
});

test('a branch with its own commit that reached the base is still freed', () => {
  fx = poolFixture();
  acquire();
  fx.commit(fx.slot(1), 'mine.txt', 'm\n');
  fx.git(fx.slot(1), 'push', '-q', 'origin', 'HEAD:main');
  const r = reap(2);
  assert.equal(r.action, 'freed', JSON.stringify(r));
});

test('a slot whose HEAD left its merged lease branch and holds work is kept', () => {
  fx = poolFixture();
  acquire();
  const dir = fx.slot(1);
  fx.commit(dir, 'a.txt', 'a\n');
  fx.git(dir, 'push', '-q', 'origin', 'HEAD:main');
  fx.git(dir, 'switch', '-qc', 'feat/next');
  fx.commit(dir, 'b.txt', 'b\n');
  fx.write(dir, 'wip.txt');
  const r = reap(2);
  assert.equal(r.action, 'keep', JSON.stringify(r));
  assert.equal(r.keep, 'orphaned');
  assert.ok(existsSync(path.join(dir, 'wip.txt')));
  assert.equal(fx.git(dir, 'branch', '--show-current'), 'feat/next');
});
