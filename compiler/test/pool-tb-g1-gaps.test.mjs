// TB-G1 added Do items (rows of docs/plans/evidence/tb-pool-parity.md in vivantel/akasha): idempotent acquire, reap before full,
// vanished worktrees, release without a lease, release --expect, and the gate's reading of substitutions and empty commands.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };

test('rows 8 and 23: acquire returns the slot the session already holds', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/a', '--session', 's1'));
  const again = ok(fx.pool('acquire', '--branch', 'feat/a', '--session', 's1', '--json')).json();
  assert.equal(again.slot, 'pool-01');
  assert.equal(fx.readLease(2), null);
  ok(fx.pool('acquire', '--session', 's2'));
  assert.equal(ok(fx.pool('session', 's2', '--json')).json().slot, 'pool-02');
  assert.equal(fx.readLease(3), null);
});

test('row 21: a full pool reaps a merged slot before it refuses', () => {
  fx = poolFixture({ config: { size: 2 } });
  const dir = fx.freeSlot(1);
  fx.git(dir, 'switch', '-qc', 'feat/m');
  fx.commit(dir, 'm.txt', 'm\n', 'feat: m');
  fx.git(dir, 'push', '-q', 'origin', 'feat/m');
  fx.writeLease(1, { branch: 'feat/m', claimedAt: new Date(Date.now() - 5 * 3600e3).toISOString() }); // past the owner's lease
  fx.squashOntoBase('feat/m');
  ok(fx.pool('acquire', '--branch', 'feat/o'));
  fx.git(fx.main, 'fetch', '-q');
  const third = ok(fx.pool('acquire', '--branch', 'feat/n', '--json')).json();
  assert.equal(third.slot, 'pool-01');
});

test('rows 35, 52 and 55: a lease whose worktree is gone and whose branch is pushed is dropped; acquire prunes the record', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/v'));
  fx.commit(fx.slot(1), 'v.txt', 'v\n', 'feat: v');
  fx.git(fx.slot(1), 'push', '-q', 'origin', 'feat/v');
  rmSync(fx.slot(1), { recursive: true, force: true });
  const got = ok(fx.pool('acquire', '--branch', 'feat/v', '--json')).json();
  assert.equal(got.branch, 'feat/v');
  assert.equal(fx.git(got.path, 'branch', '--show-current'), 'feat/v');
});

test('row 35: doctor keeps the lease of a vanished slot whose branch holds unpushed commits', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/u'));
  fx.commit(fx.slot(1), 'u.txt', 'u\n', 'feat: u');
  rmSync(fx.slot(1), { recursive: true, force: true });
  ok(fx.pool('doctor'));
  assert.ok(fx.readLease(1));
});

test('row 40: release without a lease names the HEAD branch and frees a clean pushed slot', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/l'));
  fx.commit(fx.slot(1), 'l.txt', 'l\n', 'feat: l');
  fx.git(fx.slot(1), 'push', '-q', 'origin', 'feat/l');
  fx.write(fx.slot(1), 'wip.txt');
  rmSync(fx.leaseFile(1));
  const dirty = fx.pool('release', 'pool-01');
  assert.notEqual(dirty.code, 0);
  assert.match(dirty.err, /holds no lease; HEAD is feat\/l/);
  rmSync(fx.slot(1) + '/wip.txt');
  const done = ok(fx.pool('release', 'pool-01'));
  assert.match(done.out, /released pool-01/);
  assert.match(done.out, /feat\/l/);
});

test('row 66: release --expect refuses on a mismatch, --force included', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--branch', 'feat/e'));
  for (const args of [['--expect', 'fix/theirs'], ['--expect', '-'], ['--expect', 'fix/theirs', '--force']]) {
    const r = fx.pool('release', 'pool-01', ...args);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /expects .* but .*feat\/e/);
  }
  assert.ok(fx.readLease(1));
  ok(fx.pool('release', 'pool-01', '--expect', 'feat/e'));
  assert.equal(fx.readLease(1), null);
});

test('rows 76 and 79: the gate reads substitutions as commands and an empty command fails closed', () => {
  fx = poolFixture({ config: { size: 3, warm: 0, only: true } });
  mkdirSync(path.join(fx.main, 'docs/guardrails'), { recursive: true });
  writeFileSync(path.join(fx.main, 'AGENTS.md'), '# Project\n');
  writeFileSync(path.join(fx.main, 'docs/guardrails/work-happens-in-pool-worktrees.md'), `---\nid: work-happens-in-pool-worktrees\ntitle: t\nstatus: active\ndate: 2026-11-01\ntags: [guardrail]\ngoverned-by: 0001-x\ngrounded-in: [0001-x]\nderivation-note: x\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: c\n      run: builtin:pool-isolation\n---\n\n## Guardrail\n\nx\n`);
  const call = (command) => fx.run(['hook', 'pre-tool', '--host', 'claude-code', '--project', fx.main], { env: { GO_GETTER_POOL_NO_BG: '1' }, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: fx.main }) }).code;
  assert.equal(call('ls $(touch f)'), 2);
  assert.equal(call('ls `touch f`'), 2);
  assert.equal(call(''), 2);
  assert.equal(call('ls $(git rev-parse HEAD)'), 0);
  assert.equal(call("echo '$(touch f)'"), 0);
});
