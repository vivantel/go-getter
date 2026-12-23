// TB-G1 (docs/plans/termenbox-adopts-go-getter-flow.md): a slot whose HEAD left its lease branch, and slots a session still holds at its end.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const NO_BG = { GO_GETTER_POOL_NO_BG: '1' };
const endHook = (session) => fx.run(['hook', 'session-end', '--host', 'claude-code', '--project', fx.main], { env: NO_BG, input: JSON.stringify({ session_id: session, cwd: fx.main }) });
const claimThenSwitch = (session) => {
  assert.equal(fx.pool('acquire', '--branch', 'docs/a', '--session', session).code, 0);
  fx.git(fx.slot(1), 'switch', '-q', '-c', 'fix/b');
};

test('acquire with a branch and a session records both', () => {
  fx = poolFixture();
  assert.equal(fx.pool('acquire', '--branch', 'docs/a', '--session', 's1').code, 0);
  assert.deepEqual([fx.readLease(1).branch, fx.readLease(1).session], ['docs/a', 's1']);
});

test('status and doctor flag lease-head-mismatch and change nothing; --mine lists the session slots', () => {
  fx = poolFixture();
  claimThenSwitch('s1');
  const s = fx.pool('status', '--json').json().slots[0];
  assert.equal(s.flag, 'lease-head-mismatch');
  assert.deepEqual([s.branch, s.head], ['docs/a', 'fix/b']);
  assert.match(fx.pool('status').out, /lease-head-mismatch/);
  const d = fx.pool('doctor', '--json').json();
  assert.deepEqual(d.filter((x) => x.action === 'flag').map((x) => [x.slot, x.reason]).map(([a, r]) => [a, /lease-head-mismatch.*docs\/a.*fix\/b/.test(r)]), [['pool-01', true]]);
  assert.equal(fx.git(fx.slot(1), 'branch', '--show-current'), 'fix/b');
  assert.equal(fx.readLease(1).branch, 'docs/a');
  assert.deepEqual(fx.pool('status', '--mine', '--session', 's1', '--json').json().slots.map((x) => x.slot), ['pool-01']);
  assert.deepEqual(fx.pool('status', '--mine', '--session', 'other', '--json').json().slots, []);
});

test('the 2026-12-22 case: session ends on a switched, clean, pushed slot: reported and released', () => {
  fx = poolFixture();
  claimThenSwitch('s1');
  fx.commit(fx.slot(1), 'f.txt', 'f\n', 'feat: f');
  fx.git(fx.slot(1), 'push', '-q', 'origin', 'fix/b');
  const r = endHook('s1');
  assert.match(r.err, /pool-01 \(lease docs\/a, HEAD fix\/b, clean, pushed\)/);
  assert.equal(fx.readLease(1), null);
});

test('with unsaved work the slot is reported as still held and kept', () => {
  fx = poolFixture();
  claimThenSwitch('s1');
  fx.write(fx.slot(1), 'wip.txt', 'w\n');
  const r = endHook('s1');
  assert.match(r.err, /slots still held: pool-01 \(lease docs\/a, HEAD fix\/b, unsaved, pushed\)/);
  assert.equal(fx.readLease(1).branch, 'docs/a');
});
