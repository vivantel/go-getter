// A stale `index.lock` in one slot must not stop the pool (review of the pool, PERF-2).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };

test('a locked free slot is passed over, named by status and repaired by the command doctor prints', () => {
  fx = poolFixture();
  fx.freeSlot(1);
  const lock = path.join(fx.git(fx.slot(1), 'rev-parse', '--absolute-git-dir'), 'index.lock');
  writeFileSync(lock, '');
  const slot = ok(fx.pool('status', '--json')).json().slots[0];
  assert.equal(slot.state, 'unmanaged');
  assert.equal(slot.reason, 'index-locked');
  assert.ok(ok(fx.pool('acquire', '--branch', 'feat/b')).out.includes(fx.slot(2)));
  assert.ok(ok(fx.pool('doctor')).out.includes(`rm '${lock}'`));
});
