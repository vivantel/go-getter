// One owner per slot (review of the pool, ADV-1): a host's session id reaches the pool without anybody passing it, and a live slot
// that names a session is handed only to that session.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const host = (id) => ({ env: { CLAUDE_CODE_SESSION_ID: id } });
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const task = ['worktree', 'new', 'task', '--branch', 'feat/task'];

test('the host session id is recorded and a second session is refused the live slot', () => {
  fx = poolFixture();
  ok(fx.run(task, host('A')));
  assert.equal(fx.readLease(1).session, 'A');
  const other = fx.run(task, host('B'));
  assert.equal(other.code, 1, other.out);
  assert.match(other.err, /pool-01 already holds feat\/task for another session/);
  assert.equal(fx.readLease(1).session, 'A');
});

test('a live slot is refused when only one side has a session id', () => {
  fx = poolFixture();
  ok(fx.run(task, host('A')));
  const bare = fx.run(task);
  assert.equal(bare.code, 1, bare.out);
  assert.equal(fx.readLease(1).session, 'A');
  ok(fx.run(['worktree', 'new', 'other', '--branch', 'feat/other']));
  const named = fx.run(['worktree', 'new', 'other', '--branch', 'feat/other'], host('D'));
  assert.equal(named.code, 1, named.out);
  assert.equal(fx.readLease(2).session, null);
});

test('the same session resumes its slot, unsaved work included, and acquire is idempotent for it', () => {
  fx = poolFixture();
  ok(fx.run(task, host('A')));
  fx.write(fx.slot(1), 'wip.txt');
  const again = ok(fx.run(task, host('A')));
  assert.ok(again.out.includes(fx.slot(1)), again.out);
  const first = ok(fx.run(['pool', 'acquire', '--branch', 'feat/same'], host('A'))).out;
  assert.equal(ok(fx.run(['pool', 'acquire', '--branch', 'feat/same'], host('A'))).out, first);
});

test('--session and GO_GETTER_SESSION win over the host id', () => {
  fx = poolFixture();
  ok(fx.run([...task, '--session', 'flag'], host('A')));
  assert.equal(fx.readLease(1).session, 'flag');
  ok(fx.run(['pool', 'acquire', '--branch', 'feat/env'], { env: { CLAUDE_CODE_SESSION_ID: 'A', GO_GETTER_SESSION: 'env' } }));
  assert.equal(fx.readLease(2).session, 'env');
});

test('with no id on either side a clean slot is returned as before, and a bare acquire still needs a name', () => {
  fx = poolFixture();
  ok(fx.run(task));
  ok(fx.run(task));
  const bare = fx.run(['pool', 'acquire'], host('A'));
  assert.equal(bare.code, 1, bare.out);
  assert.match(bare.err, /give --branch/);
});
