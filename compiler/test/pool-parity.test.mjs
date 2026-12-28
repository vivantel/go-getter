// WP21 of docs/plans/worktree-pool.md: the gaps left against the termenbox pool, on a throwaway origin.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';
import { isolationRefusal } from '../src/pool/gate.mjs';
import { lockPath, withLock } from '../src/pool/lock.mjs';
import { release } from '../src/pool/slots.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (...a) => {
  const r = fx.pool(...a);
  assert.equal(r.code, 0, r.err);
  return r;
};

test('release accepts a slot number or the branch a slot holds', () => {
  fx = poolFixture();
  ok('acquire', '--branch', 'feat/one');
  ok('acquire', '--branch', 'feat/pool-01');
  ok('release', 'feat/pool-01');
  assert.ok(fx.readLease(1), 'a branch whose last part looks like a slot names its own slot');
  assert.equal(fx.readLease(2), null);
  ok('release', '1');
  assert.equal(fx.readLease(1), null);
  assert.match(fx.pool('release', 'feat/none').err, /no pool slot holds "feat\/none"/);
});

test('acquire prints the bare path', () => {
  fx = poolFixture();
  assert.equal(ok('acquire', '--branch', 'feat/bare').out, `${fx.slot(1)}\n`);
  assert.equal(ok('acquire', '--session', 's-1').out, `${fx.slot(2)}\n`);
});

test('adopt --branch switches a detached claimed slot to an existing branch', () => {
  fx = poolFixture();
  ok('acquire', '--session', 's-1');
  fx.git(fx.main, 'branch', 'feat/kept', 'origin/main');
  const r = fx.run(['pool', 'adopt', 'pool-01', '--branch', 'feat/kept', '--session', 's-1']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fx.git(fx.slot(1), 'branch', '--show-current'), 'feat/kept');
  assert.equal(fx.readLease(1).branch, 'feat/kept');
});

test('adopt --branch refuses another live session, and commits the branch does not hold', () => {
  fx = poolFixture();
  ok('acquire', '--session', 's-1');
  fx.git(fx.main, 'branch', 'feat/kept', 'origin/main');
  assert.match(fx.pool('adopt', 'pool-01', '--branch', 'feat/kept', '--session', 's-2').err, /another session that is alive/);
  const sha = fx.commit(fx.slot(1), 'w.txt', 'w\n');
  assert.match(fx.pool('adopt', 'pool-01', '--branch', 'feat/kept', '--session', 's-1').err, /would be left behind/);
  assert.equal(fx.git(fx.slot(1), 'rev-parse', 'HEAD'), sha);
  assert.equal(fx.readLease(1).branch, null);
});

test('status marks a dirty claimed slot', () => {
  fx = poolFixture({ config: { scratch: ['tmp/'] } });
  ok('acquire', '--branch', 'feat/clean');
  ok('acquire', '--branch', 'feat/dirty');
  fx.write(fx.slot(1), 'tmp/scratch.log');
  fx.write(fx.slot(2), 'new.txt');
  const { slots } = ok('status', '--json').json();
  assert.equal(slots[0].dirty, undefined);
  assert.equal(slots[1].dirty, 1);
  assert.match(ok('status').out, /pool-02\tclaimed\tfeat\/dirty\tdirty \(1 changed\)/);
});

test('main checkout sync ignores untracked files and says why it skipped', () => {
  fx = poolFixture({ config: { syncMain: 'on', warm: 0 } });
  const old = fx.git(fx.main, 'rev-parse', 'HEAD');
  const next = fx.commit(fx.main, 'next.txt', 'next\n');
  fx.git(fx.main, 'push', '-q', 'origin', 'main');
  assert.match(ok('warm', '--sync').err, /main checkout not moved: it is on branch main/);
  fx.git(fx.main, 'checkout', '-q', '--detach', old);
  fx.write(fx.main, 'README.md', 'mine\n');
  assert.match(ok('warm', '--sync').err, /main checkout not moved: it has changes to tracked files/);
  fx.git(fx.main, 'checkout', '-q', '--', 'README.md');
  fx.write(fx.main, 'next.txt', 'untracked and in the way\n');
  assert.match(ok('warm', '--sync').err, /main checkout not moved: .*untracked/i);
  assert.equal(readFileSync(path.join(fx.main, 'next.txt'), 'utf8'), 'untracked and in the way\n');
  fs.rmSync(path.join(fx.main, 'next.txt'));
  fx.write(fx.main, 'notes.txt', 'keep\n');
  ok('warm', '--sync');
  assert.equal(fx.git(fx.main, 'rev-parse', 'HEAD'), next);
  assert.ok(existsSync(path.join(fx.main, 'notes.txt')));
});

test('the isolation gate stops read programs that write a file', () => {
  fx = poolFixture();
  const env = { ...process.env };
  process.env.GO_GETTER_TEST_MODE = '1';
  process.env.GO_GETTER_POOL_CONFIG = JSON.stringify({ size: 3, only: 'on' });
  const refused = (command) => Boolean(isolationRefusal({ cwd: fx.main, kind: 'shell', command }));
  try {
    const writers = ['sort -o out in', 'sort -uo out in', 'sort -oout in', 'sort --output=out in', 'sort --out out in', 'sort --compress-program=sh in',
      'uniq in out', 'uniq -c -f 1 in out', 'ls | uniq - out', 'tree -o out', 'less -o out in', 'less --log-file=out in', 'file -C -m magic',
      'git diff --output=out', 'git log -1 --output out', 'find . -fprint0 out'];
    assert.deepEqual(writers.filter((c) => !refused(c)), []);
    const readers = ['sort in', 'sort -k 2 -t o in', 'sort -to in', 'sort -rn in | uniq -c', 'uniq -c in', 'uniq -f 1 -s 2 -w 3 in', 'uniq in 2>/dev/null', 'tree -L 2', 'less in', 'file in', 'git diff --stat'];
    assert.deepEqual(readers.filter(refused), []);
  } finally {
    process.env = env;
  }
});

const lockUrl = new URL('../src/pool/lock.mjs', import.meta.url).href;
const deadOwner = JSON.stringify({ pid: 2 ** 22 - 1, start: '1', since: 1 });

test('a takeover of a dead lock cannot admit two holders', () => {
  fx = poolFixture();
  const lock = lockPath(fx.main);
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), deadOwner);
  const inside = path.join(fx.parent, 'b-inside');
  // B contends for the same dead lock in its own process, and stays inside for a while once it gets in.
  const b = `import fs from 'node:fs'; import { withLock } from '${lockUrl}';
    withLock(process.argv[1], () => { fs.writeFileSync(process.argv[2], ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); fs.rmSync(process.argv[2]); }, { waitMs: 10000 });`;
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const real = fs.renameSync;
  let paused = false;
  let child;
  let both = false;
  // A judged the lock dead and is about to move it away: B runs now, and a third contender right after the move.
  fs.renameSync = (from, to) => {
    if (paused || from !== lock) return real(from, to);
    paused = true;
    child = spawn(process.execPath, ['--input-type=module', '-e', b, fx.main, inside], { stdio: 'inherit' });
    for (let i = 0; i < 100 && !existsSync(inside); i++) sleep(10);
    real(from, to);
    try {
      withLock(fx.main, () => { both = existsSync(inside); }, { waitMs: 0 });
    } catch (err) {
      if (err.code !== 'LOCK_HELD') throw err;
    }
  };
  syncBuiltinESMExports();
  try {
    withLock(fx.main, () => {}, { waitMs: 10000 });
  } finally {
    fs.renameSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(paused, 'the takeover was reached');
  assert.equal(both, false, 'two processes held the lock at once');
  return new Promise((resolve) => child.on('close', resolve)).then((code) => assert.equal(code, 0, 'B got the lock in its turn'));
});

test('a takeover that crashed does not block the next one', () => {
  fx = poolFixture();
  const lock = lockPath(fx.main);
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), deadOwner);
  // A process that dies as it is about to move the dead lock away, leaving its takeover behind.
  const dies = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { withLock } from '${lockUrl}';
    const real = fs.renameSync; fs.renameSync = (from, to) => (from === process.argv[2] ? process.exit(9) : real(from, to)); syncBuiltinESMExports();
    withLock(process.argv[1], () => {});`;
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', dies, fx.main, lock]), { status: 9 });
  const code = `import { withLock } from '${lockUrl}'; withLock(process.argv[1], () => {}, { waitMs: 2000 });`;
  execFileSync(process.execPath, ['--input-type=module', '-e', code, fx.main]);
  assert.ok(!existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((f) => f.startsWith('go-getter-worktree.lock')), []);
});

test('doctor looks for merged branches outside the lock', () => {
  fx = poolFixture();
  ok('acquire', '--branch', 'feat/done');
  fx.commit(fx.slot(1), 'd.txt', 'd\n');
  fx.squashOntoBase('feat/done');
  ok('release', 'pool-01');
  const log = path.join(fx.parent, 'locked-git.log');
  const gitBin = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = path.join(fx.parent, 'bin', 'git');
  writeFileSync(shim, `#!/bin/sh\nif [ -d '${lockPath(fx.main)}' ]; then echo "$*" >> '${log}'; fi\nexec '${gitBin}' "$@"\n`);
  chmodSync(shim, 0o755);
  assert.match(ok('doctor').out, /merged-branch\tfeat\/done/);
  const held = existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert.doesNotMatch(held, /cherry|commit-tree|--is-ancestor/);
});

test('adopt keeps a fresh worktree, and removes one that was merged', () => {
  fx = poolFixture();
  const fresh = path.join(fx.parent, 'fresh');
  fx.git(fx.main, 'worktree', 'add', '-q', '-b', 'feat/fresh', fresh, 'origin/main');
  assert.match(ok('adopt', fresh).out, /adopted pool-01 \(feat\/fresh\)/);
  assert.equal(fx.git(fx.main, 'branch', '--list', 'feat/fresh').replace(/^[+* ]+/, ''), 'feat/fresh');
  // Merged with a merge commit: its head is in the base, beside the base's own line.
  const merged = path.join(fx.parent, 'merged');
  fx.git(fx.main, 'worktree', 'add', '-q', '-b', 'feat/merged', merged, 'origin/main');
  fx.commit(merged, 'm.txt', 'm\n');
  fx.git(fx.main, 'merge', '-q', '--no-ff', '-m', 'merge', 'feat/merged');
  fx.git(fx.main, 'push', '-q', 'origin', 'main');
  assert.match(ok('adopt', merged).out, /removed/);
  assert.ok(!existsSync(merged));
});


test('release by branch leaves a slot that changed hands before the lock', () => {
  fx = poolFixture();
  ok('acquire', '--branch', 'feat/old');
  const lock = lockPath(fx.main);
  const env = { ...process.env };
  process.env.GO_GETTER_TEST_MODE = '1';
  process.env.GO_GETTER_POOL_CONFIG = JSON.stringify({ size: 3, base: fx.base });
  const real = fs.mkdirSync;
  let swapped = false;
  // The slot is released and claimed again between the look for the branch and the lock.
  fs.mkdirSync = (dir, ...a) => {
    if (dir === lock && !swapped) {
      swapped = true;
      fx.git(fx.slot(1), 'switch', '-q', '-c', 'feat/new');
      writeFileSync(fx.leaseFile(1), JSON.stringify({ ...fx.readLease(1), branch: 'feat/new' }));
    }
    return real(dir, ...a);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => release(fx.main, 'feat/old', { force: true }), /no longer holds "feat\/old"/);
  } finally {
    fs.mkdirSync = real;
    syncBuiltinESMExports();
    process.env = env;
  }
  assert.equal(fx.readLease(1).branch, 'feat/new');
});

test('adopt --branch does not write over an ignored file', () => {
  fx = poolFixture();
  const w = path.join(fx.parent, 'w');
  fx.git(fx.main, 'worktree', 'add', '-q', '-b', 'feat/kept', w, 'origin/main');
  fx.write(w, 'node_modules/x', 'from the branch\n');
  fx.git(w, 'add', '-f', 'node_modules/x');
  fx.git(w, 'commit', '-qm', 'feat: x');
  fx.git(fx.main, 'worktree', 'remove', '--force', w);
  ok('acquire', '--session', 's-1');
  fx.write(fx.slot(1), 'node_modules/x', 'mine\n');
  const claimed = fx.pool('adopt', 'pool-01', '--branch', 'feat/kept', '--session', 's-1');
  assert.notEqual(claimed.code, 0);
  assert.equal(readFileSync(path.join(fx.slot(1), 'node_modules/x'), 'utf8'), 'mine\n');
  const other = path.join(fx.parent, 'other');
  fx.git(fx.main, 'worktree', 'add', '-q', '--detach', other, 'origin/main');
  fx.write(other, 'node_modules/x', 'mine too\n');
  assert.notEqual(fx.pool('adopt', other, '--branch', 'feat/kept').code, 0);
  const moved = [other, fx.slot(2)].find((d) => existsSync(d));
  assert.equal(readFileSync(path.join(moved, 'node_modules/x'), 'utf8'), 'mine too\n');
  assert.equal(moved, other, 'a refused adopt moves nothing');
});

test('adopt --branch moves nothing when the branch is checked out elsewhere', () => {
  fx = poolFixture();
  const other = path.join(fx.parent, 'other');
  fx.git(fx.main, 'worktree', 'add', '-q', '--detach', other, 'origin/main');
  fx.commit(other, 'o.txt', 'o\n');
  fx.git(other, 'branch', 'feat/held');
  fx.git(fx.main, 'switch', '-q', 'feat/held');
  assert.match(fx.pool('adopt', other, '--branch', 'feat/held').err, /checked out in/);
  assert.ok(existsSync(other));
  assert.ok(!existsSync(fx.slot(1)));
});

test('doctor forgets a released branch only under the lock, and not on a dry run', () => {
  fx = poolFixture();
  const released = path.join(fx.main, '.go-getter', 'pool', 'released');
  const marker = path.join(released, encodeURIComponent('feat/gone'));
  mkdirSync(released, { recursive: true });
  writeFileSync(path.join(fx.main, '.go-getter', 'pool', '.gitignore'), '*\n');
  writeFileSync(marker, '');
  ok('doctor', '--dry-run');
  assert.ok(existsSync(marker), 'a dry run changes nothing');
  // The branch appears, released again, right after the unlocked look found none.
  const gitBin = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = path.join(fx.parent, 'bin', 'git');
  writeFileSync(shim, `#!/bin/sh\n'${gitBin}' "$@"\ncode=$?\ncase "$*" in *refs/heads/feat/gone*) [ -d '${lockPath(fx.main)}' ] || '${gitBin}' -C '${fx.main}' branch -f feat/gone HEAD;; esac\nexit $code\n`);
  chmodSync(shim, 0o755);
  ok('doctor');
  assert.ok(existsSync(marker));
});
