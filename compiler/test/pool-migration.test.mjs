// WP15 of the worktree-pool plan: the pool never takes a slot it did not hand out.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
delete process.env.GO_GETTER_SESSION;
const HOUR = 3600e3;
const at = (ms) => ({ GO_GETTER_CLOCK_OFFSET_MS: String(ms) });
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const status = (env) => ok(fx.run(['pool', 'status', '--json'], { env })).json();
const slotState = (name, env) => status(env).slots.find((s) => s.slot === name);
const sized = (size) => ({ GO_GETTER_POOL_CONFIG: JSON.stringify({ size, base: 'main', claimGraceSeconds: 600, sessionTtlSeconds: 43200 }) });
const head = (dir) => fx.git(dir, 'rev-parse', 'HEAD');
const advanceBase = () => { fx.commit(fx.main, 'base.txt', 'b\n'); fx.git(fx.main, 'push', '-q', 'origin', 'main'); };

test('30 slots of another tool under a pool of 10 are all listed, and none is freed, reused or hidden', () => {
  fx = poolFixture({ config: { size: 10 } });
  const numbers = Array.from({ length: 30 }, (_, i) => i + 1);
  for (const n of numbers) fx.write(fx.foreignSlot(n), 'node_modules/cache', 'theirs\n');
  fx.write(fx.slot(2), 'notes.txt', 'theirs\n');
  fx.git(fx.slot(3), 'switch', '-q', '-c', 'feat/theirs');
  const before = numbers.map((n) => head(fx.slot(n)));
  advanceBase();

  const first = status();
  assert.deepEqual(first.slots.map((s) => s.state), numbers.map(() => 'unmanaged'));
  assert.equal(first.available, 0);

  assert.notEqual(fx.pool('acquire', '--branch', 'feat/mine').code, 0);
  ok(fx.pool('warm', '--sync'));
  ok(fx.run(['pool', 'reap', '--sync'], { env: at(50 * HOUR) }));
  ok(fx.pool('end-session', 's-one'));
  ok(fx.pool('doctor'));
  for (const slot of ['pool-01', 'pool-25']) {
    const r = fx.pool('release', slot, '--force');
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.err, /pool adopt/);
  }

  assert.equal(status().slots.length, 30);
  for (const n of numbers) {
    assert.equal(head(fx.slot(n)), before[n - 1], `pool-${n} moved`);
    assert.equal(readFileSync(path.join(fx.slot(n), 'node_modules/cache'), 'utf8'), 'theirs\n');
  }
  assert.ok(existsSync(path.join(fx.slot(2), 'notes.txt')));
});

test('adopt --free records a clean detached slot as free, and only that', () => {
  fx = poolFixture();
  fx.foreignSlot(1);
  fx.commit(fx.foreignSlot(2), 'work.txt', 'w\n');
  fx.write(fx.foreignSlot(3), 'loose.txt');
  for (const slot of ['pool-02', 'pool-03']) assert.notEqual(fx.pool('adopt', slot, '--free').code, 0, slot);
  ok(fx.pool('adopt', 'pool-01', '--free'));
  assert.equal(slotState('pool-01').state, 'free');
  assert.equal(slotState('pool-02').state, 'unmanaged');
  assert.equal(ok(fx.pool('acquire', '--branch', 'feat/next', '--json')).json().slot, 'pool-01');
  assert.notEqual(fx.pool('adopt', 'pool-01', '--free').code, 0);
});

test('adopt --session takes a detached slot with its own commits for the session', () => {
  fx = poolFixture();
  const tip = fx.commit(fx.foreignSlot(1), 'work.txt', 'w\n');
  ok(fx.pool('adopt', 'pool-01', '--session', 's-one'));
  assert.deepEqual([fx.readLease(1).session, fx.readLease(1).branch], ['s-one', null]);
  ok(fx.pool('end-session', 's-one'));
  assert.equal(head(fx.slot(1)), tip);
  assert.equal(slotState('pool-01').state, 'claimed');
});

test('adopting a clean slot on a branch with no commits keeps slot and branch', () => {
  fx = poolFixture();
  fx.git(fx.foreignSlot(1), 'switch', '-q', '-c', 'feat/fresh');
  ok(fx.pool('adopt', 'pool-01'));
  ok(fx.pool('reap', '--sync'));
  assert.equal(fx.readLease(1).branch, 'feat/fresh');
  assert.equal(fx.git(fx.slot(1), 'branch', '--show-current'), 'feat/fresh');
});

test('a slot with a lease made before the record existed stays the pool\'s once released', () => {
  fx = poolFixture();
  fx.foreignSlot(1);
  fx.writeLease(1, { branch: null });
  ok(fx.pool('release', 'pool-01'));
  assert.equal(slotState('pool-01').state, 'free');
});

test('a slot the pool creates is recorded, and the record goes with the directory', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/a'));
  ok(fx.pool('release', 'pool-01'));
  assert.equal(slotState('pool-01').state, 'free');
  fx.git(fx.main, 'worktree', 'remove', '--force', fx.slot(1));
  ok(fx.pool('doctor'));
  fx.foreignSlot(1);
  assert.equal(slotState('pool-01').state, 'unmanaged');
});

const recordFile = (n) => path.join(fx.main, '.go-getter', 'pool', 'slots', `pool-0${n}`);

test('doctor leaves a directory in a slot\'s place that the pool did not make', () => {
  fx = poolFixture();
  fx.write(fx.slot(1), 'theirs.txt', 'theirs\n');
  ok(fx.pool('doctor'));
  assert.equal(readFileSync(path.join(fx.slot(1), 'theirs.txt'), 'utf8'), 'theirs\n');
});

test('a recorded slot that another tool removed and made again is not the pool\'s', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/a'));
  ok(fx.pool('release', 'pool-01'));
  fx.git(fx.main, 'worktree', 'remove', '--force', fx.slot(1));
  fx.foreignSlot(1);
  assert.equal(slotState('pool-01').reason, 'not-made-by-the-pool');
  const r = fx.pool('release', 'pool-01', '--force');
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.err, /pool adopt/);
});

test('the full pool and doctor point at adopt --free for slots the pool did not record', () => {
  fx = poolFixture({ config: { size: 1 } });
  fx.foreignSlot(1);
  assert.match(fx.pool('acquire', '--branch', 'feat/a').err, /pool adopt pool-01 --free/);
  assert.match(fx.pool('doctor').out, /pool adopt pool-01 --free/);
});

test('a failing post-checkout hook leaves the slot it made recorded', () => {
  fx = poolFixture();
  const hook = path.join(fx.main, '.git', 'hooks', 'post-checkout');
  fx.write(path.dirname(hook), 'post-checkout', '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o755);
  assert.notEqual(fx.pool('acquire', '--branch', 'feat/a').code, 0);
  assert.equal(slotState('pool-01').state, 'free');
});

test('a failed worktree add leaves no record', () => {
  fx = poolFixture();
  writeFileSync(path.join(fx.main, '.git', 'worktrees'), 'not a directory\n');
  assert.notEqual(fx.pool('acquire', '--branch', 'feat/a').code, 0);
  assert.ok(!existsSync(fx.slot(1)));
  assert.ok(!existsSync(recordFile(1)));
});

test('slots numbered above pool-size are listed, reaped and ended, never handed out', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/a'));
  ok(fx.pool('acquire', '--session', 's-two'));
  ok(fx.pool('acquire', '--branch', 'feat/c'));
  assert.deepEqual(status(sized(1)).slots.map((s) => [s.slot, s.state]), [['pool-01', 'claimed'], ['pool-02', 'claimed'], ['pool-03', 'claimed']]);
  ok(fx.run(['pool', 'end-session', 's-two'], { env: sized(1) }));
  assert.equal(fx.readLease(2), null);
  const reaped = ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: { ...sized(1), ...at(50 * HOUR) } })).json();
  assert.ok(reaped.some((r) => r.slot === 'pool-03' && r.action === 'freed'), JSON.stringify(reaped));
  const after = status(sized(1));
  assert.equal(after.slots.find((s) => s.slot === 'pool-02').reason, 'above-pool-size');
  ok(fx.run(['pool', 'release', 'pool-01'], { env: sized(1) }));
  assert.equal(status(sized(1)).available, 1);
  assert.equal(ok(fx.run(['pool', 'acquire', '--branch', 'feat/d', '--json'], { env: sized(1) })).json().slot, 'pool-01');
  assert.notEqual(fx.run(['pool', 'acquire', '--branch', 'feat/e'], { env: sized(1) }).code, 0);
});
