// Plan step S9 (docs/plans/single-run-flow.md): `worktree new` for a branch whose claimed slot holds unsaved work refuses and names the
// slot; the caller takes another slot or stops as `owner`. A clean claimed slot is still reused.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const wt = (...a) => fx.run(['worktree', ...a]);

test('a clean claimed slot for the branch is still returned as existing', () => {
  fx = poolFixture({ config: { size: 2, warm: 0 } });
  assert.equal(wt('new', 'fix-bug', '--branch', 'fix/bug').code, 0);
  const again = wt('new', 'fix-bug', '--branch', 'fix/bug');
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /already exists/);
});

test('a claimed slot with an uncommitted file refuses and names the slot and the way out', () => {
  fx = poolFixture({ config: { size: 2, warm: 0 } });
  const first = wt('new', 'fix-bug', '--branch', 'fix/bug');
  const dir = first.out.split('\n')[0].replace(/ \(.*\)$/, '');
  writeFileSync(path.join(dir, 'scratch.txt'), 'work in progress\n');
  const again = wt('new', 'fix-bug', '--branch', 'fix/bug');
  assert.notEqual(again.code, 0);
  assert.match(again.err, /pool-01/);
  assert.match(again.err, /1 changed file/);
  assert.match(again.err, /continue there|another branch|owner/);
});

test('a claimed slot with an unpushed commit refuses too', () => {
  fx = poolFixture({ config: { size: 2, warm: 0 } });
  const first = wt('new', 'fix-bug', '--branch', 'fix/bug');
  const dir = first.out.split('\n')[0].replace(/ \(.*\)$/, '');
  fx.commit(dir, 'a.txt', 'a\n', 'feat: local only');
  const again = wt('new', 'fix-bug', '--branch', 'fix/bug');
  assert.notEqual(again.code, 0);
  assert.match(again.err, /pool-01/);
  assert.match(again.err, /1 unpushed commit/);
});
