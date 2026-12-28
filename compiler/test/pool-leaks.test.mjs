// Nothing leaks (WP16): every slot, lease, branch, backup, log and process of the pool has a path back.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { poolFixture } from './helpers/pool-fixture.mjs';
import { isRecorded, makingSlot, readLease, recordedSlots } from '../src/pool/lease.mjs';
import { acquire, release } from '../src/pool/slots.mjs';
import { endSession } from '../src/pool/session.mjs';
import { reap, reapInBackground } from '../src/pool/reap.mjs';
import { doctor } from '../src/pool/doctor.mjs';
import { classify } from '../src/pool/state.mjs';
import { poolConfig } from '../src/pool/config.mjs';
import { warmInBackground } from '../src/pool/warm.mjs';

const DAY = 86400e3;
const later = (ms) => ({ GO_GETTER_CLOCK_OFFSET_MS: String(ms) });
const ok = (r) => { assert.equal(r.code, 0, r.err + r.out); return r; };
const slotState = (fx, n) => fx.pool('status', '--json').json().slots[n - 1];
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const gitDir = (fx, dir) => fx.git(dir, 'rev-parse', '--absolute-git-dir');

function fixture(t, config) {
  const fx = poolFixture(config ? { config } : {});
  t.after(() => fx.cleanup());
  return fx;
}

test('reap frees an idle unnamed session slot only when nothing would be lost', (t) => {
  const fx = fixture(t, { size: 6 });
  const slot = (session) => ok(fx.pool('session', session, '--json')).json();
  slot('clean');
  const dirty = slot('dirty').path;
  const ahead = slot('ahead').path;
  slot(`drive-plan-WP1-${deadPid()}`);
  slot(`drive-plan-WP2-${process.pid}`);
  fx.write(dirty, 'new.txt');
  fx.commit(ahead, 'a.txt', 'a\n');

  ok(fx.pool('reap', '--sync'));
  assert.equal(slotState(fx, 1).state, 'claimed', 'a live owner keeps its slot');

  ok(fx.run(['pool', 'reap', '--sync'], { env: later(DAY) }));
  assert.equal(slotState(fx, 1).state, 'free');
  assert.equal(slotState(fx, 2).state, 'claimed');
  assert.equal(slotState(fx, 3).state, 'claimed');
  assert.equal(slotState(fx, 4).state, 'free', 'the plan run process is gone');
  assert.equal(slotState(fx, 5).state, 'claimed', 'the plan run process is alive');
  assert.ok(existsSync(path.join(dirty, 'new.txt')));
});

test('one missing slot directory does not abort the reap', (t) => {
  const fx = fixture(t);
  const gone = ok(fx.pool('acquire', '--branch', 'feat/gone', '--json')).json().path;
  fx.commit(gone, 'g.txt', 'g\n');
  ok(fx.pool('session', 'idle'));
  rmSync(gone, { recursive: true, force: true });
  const r = ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: later(DAY) })).json();
  assert.equal(r.find((x) => x.slot === 'pool-01').keep, 'missing-dir');
  assert.equal(r.find((x) => x.slot === 'pool-02').action, 'freed');
});

const sessionHook = (fx, event, session) => fx.run(['hook', event, '--host', 'claude-code'], { input: JSON.stringify({ session_id: session, cwd: fx.main }), env: { GO_GETTER_POOL_NO_BG: '1' } });

test('a failed session end is recorded and retried at the next reap', (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('session', 's1', '--json')).json().path;
  const lock = path.join(gitDir(fx, dir), 'index.lock');
  writeFileSync(lock, '');
  assert.match(sessionHook(fx, 'session-end', 's1').err, /pool-01/);
  assert.equal(slotState(fx, 1).state, 'claimed');
  rmSync(lock);
  const r = ok(fx.pool('reap', '--sync', '--json')).json();
  assert.ok(r.some((x) => x.slot === 'pool-01' && x.action === 'freed'), JSON.stringify(r));
  assert.equal(slotState(fx, 1).state, 'free');
});

test('a resumed session is not ended by the retry', (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('session', 's1', '--json')).json().path;
  const lock = path.join(gitDir(fx, dir), 'index.lock');
  writeFileSync(lock, '');
  sessionHook(fx, 'session-end', 's1');
  rmSync(lock);
  ok(sessionHook(fx, 'session-start', 's1'));
  ok(fx.pool('reap', '--sync'));
  assert.equal(slotState(fx, 1).state, 'claimed');
});

test('doctor turns a crash leftover into a claimed slot with a lapsed owner and resets nothing', (t) => {
  const fx = fixture(t);
  const named = ok(fx.pool('acquire', '--branch', 'feat/crash', '--json')).json().path;
  fx.write(named, 'keep.txt');
  rmSync(fx.leaseFile(1));
  assert.equal(slotState(fx, 1).reason, 'no-lease-has-branch');
  assert.equal(fx.run(['pool', 'acquire', '--branch', 'feat/pending'], { env: { GO_GETTER_POOL_CRASH: 'after-pending' } }).code, 99);
  assert.equal(slotState(fx, 2).reason, 'pending-lease');
  writeFileSync(`${fx.leaseFile(3)}.tmp`, '{');

  ok(fx.pool('doctor'));
  for (const n of [1, 2]) {
    const s = slotState(fx, n);
    assert.equal(s.state, 'claimed');
    assert.equal(s.owner.state, 'lapsed');
  }
  assert.ok(existsSync(path.join(named, 'keep.txt')));
  assert.equal(fx.git(named, 'branch', '--show-current'), 'feat/crash');
  assert.deepEqual(readdirSync(path.dirname(fx.leaseFile(1))).sort(), ['pool-01.json', 'pool-02.json']);
});

test('doctor leaves a branch in a directory the pool did not make', (t) => {
  const fx = fixture(t);
  const dir = fx.foreignSlot(1);
  fx.git(dir, 'switch', '-q', '-c', 'feat/theirs');
  ok(fx.pool('doctor'));
  assert.equal(readLease(fx.main, 'pool-01'), null);
});

test('the background logs are rotated', (t) => {
  const fx = fixture(t);
  const root = path.join(fx.main, '.go-getter', 'pool');
  mkdirSync(root, { recursive: true });
  for (const [name, start] of [['reap.log', reapInBackground], ['warm.log', warmInBackground]]) {
    writeFileSync(path.join(root, name), 'x'.repeat(2 * 1024 * 1024));
    start(fx.main, path.join(fx.parent, 'no-such-cli.mjs'));
    assert.ok(statSync(path.join(root, `${name}.1`)).size > 1024 * 1024);
    assert.ok(statSync(path.join(root, name)).size < 1024 * 1024);
  }
});

test('doctor lists backups and orphans, and prunes them only when an age is set', (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('acquire', '--branch', 'feat/b', '--json')).json().path;
  fx.write(dir, 'w.txt', 'work\n');
  ok(fx.pool('release', 'pool-01', '--backup'));
  fx.freeSlot(2);
  fx.git(fx.main, 'worktree', 'remove', '--force', fx.slot(2));
  fx.write(fx.slot(2), 'left.txt');
  writeFileSync(path.join(fx.main, '.go-getter', 'pool', 'slots', 'pool-02'), '');
  ok(fx.pool('doctor'));
  const theirs = path.join(fx.slots, 'orphan-09-2001-01-01T00-00-00-000Z');
  fx.write(theirs, 'theirs.txt');

  const listed = ok(fx.run(['pool', 'doctor', '--json'], { env: later(40 * DAY) })).json();
  const backup = listed.find((x) => x.action === 'backup');
  assert.ok(backup.bytes > 0);
  assert.equal(backup.ageDays, 40);
  assert.equal(listed.filter((x) => x.action === 'orphan').length, 2);
  assert.ok(existsSync(backup.path));

  const prune = { GO_GETTER_POOL_CONFIG: JSON.stringify({ size: 3, base: 'main', pruneAfterDays: 30 }) };
  ok(fx.run(['pool', 'doctor'], { env: prune }));
  assert.ok(existsSync(backup.path), 'younger than the age');
  ok(fx.run(['pool', 'doctor', '--dry-run'], { env: { ...prune, ...later(40 * DAY) } }));
  assert.ok(existsSync(backup.path));
  ok(fx.run(['pool', 'doctor'], { env: { ...prune, ...later(40 * DAY) } }));
  assert.ok(!existsSync(backup.path));
  assert.deepEqual(readdirSync(fx.slots).filter((f) => f.startsWith('orphan-')), [path.basename(theirs)], 'only orphans the pool made are pruned');
});

test('doctor lists the merged branches of released slots and never deletes them', (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('acquire', '--branch', 'feat/done', '--json')).json().path;
  fx.commit(dir, 'd.txt', 'd\n');
  fx.git(dir, 'push', '-q', 'origin', 'feat/done');
  fx.squashOntoBase('feat/done');
  ok(fx.pool('release', 'pool-01'));
  const listed = ok(fx.pool('doctor', '--json')).json().filter((x) => x.action === 'merged-branch');
  assert.deepEqual(listed.map((x) => x.branch), ['feat/done']);
  assert.ok(fx.git(fx.main, 'rev-parse', '--verify', 'refs/heads/feat/done'));
});

test('a process inside a freed slot is reported, not killed', { skip: process.platform !== 'linux' }, async (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('session', 's1', '--json')).json().path;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir, stdio: 'ignore' });
  t.after(() => child.kill());
  await new Promise((resolve) => child.once('spawn', resolve));
  const reaped = ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: later(DAY) })).json();
  assert.deepEqual(reaped[0].processes, [child.pid]);
  const listed = ok(fx.pool('doctor', '--json')).json().find((x) => x.action === 'process');
  assert.equal(listed.slot, 'pool-01');
  assert.match(listed.reason, new RegExp(`${child.pid}`));
  assert.equal(child.exitCode, null);
});

test('a slot creation that finds something already there forgets its record', (t) => {
  const fx = fixture(t);
  const dir = fx.slot(1);
  assert.throws(() => makingSlot(fx.main, 'pool-01', dir, () => {
    mkdirSync(dir, { recursive: true });
    throw Object.assign(new Error('git failed'), { stderr: `fatal: '${dir}' already exists` });
  }));
  assert.deepEqual(recordedSlots(fx.main), []);
  assert.equal(isRecorded(fx.main, 'pool-01', dir), false);
});

const advanceBase = (fx, file) => {
  fx.commit(fx.main, file, `${file}\n`);
  fx.git(fx.main, 'push', '-q', 'origin', 'main');
};

test('doctor claims a lost lease at the fork point, so an advanced base does not make its branch merged', (t) => {
  const fx = fixture(t);
  const dir = ok(fx.pool('acquire', '--branch', 'feat/lost', '--json')).json().path;
  fx.write(dir, 'keep.txt');
  rmSync(fx.leaseFile(1));
  advanceBase(fx, 'm.txt');
  ok(fx.pool('doctor'));
  ok(fx.pool('reap', '--sync'));
  assert.equal(slotState(fx, 1).state, 'claimed');
  assert.ok(existsSync(path.join(dir, 'keep.txt')));
  assert.ok(fx.git(fx.main, 'rev-parse', '--verify', 'refs/heads/feat/lost'));
});

test('a resumed or re-acquiring session beats its lease before any reap', (t) => {
  for (const back of [
    (fx) => ok(fx.run(['hook', 'session-start', '--host', 'claude-code'], { input: JSON.stringify({ session_id: 's1', cwd: fx.main }), env: { GO_GETTER_POOL_NO_BG: '1', ...later(DAY) } })),
    (fx) => ok(fx.run(['pool', 'acquire', '--session', 's1'], { env: later(DAY) })),
  ]) {
    const fx = fixture(t);
    ok(fx.pool('session', 's1'));
    back(fx);
    ok(fx.run(['pool', 'reap', '--sync'], { env: later(DAY) }));
    assert.equal(slotState(fx, 1).state, 'claimed');
  }
});

test('worktree new and adopt with a session drop its pending end retry', (t) => {
  for (const back of [
    (fx) => ok(fx.run(['worktree', 'new', 'x', '--branch', 'feat/x', '--session', 's1'])),
    (fx) => {
      fx.foreignSlot(2);
      ok(fx.pool('adopt', 'pool-02', '--session', 's1'));
    },
  ]) {
    const fx = fixture(t);
    const dir = ok(fx.pool('acquire', '--branch', 'feat/x', '--session', 's1', '--json')).json().path;
    const lock = path.join(gitDir(fx, dir), 'index.lock');
    writeFileSync(lock, '');
    sessionHook(fx, 'session-end', 's1');
    rmSync(lock);
    back(fx);
    ok(fx.pool('reap', '--sync'));
    assert.equal(slotState(fx, 1).state, 'claimed');
  }
});

test('a broken symlink does not cut a leftover size short', (t) => {
  const fx = fixture(t);
  const saved = path.join(fx.main, '.go-getter', 'pool', 'backup', 'pool-01-x');
  mkdirSync(saved, { recursive: true });
  symlinkSync('nowhere', path.join(saved, 'a-link'));
  writeFileSync(path.join(saved, 'b.txt'), 'x'.repeat(1000));
  const listed = ok(fx.pool('doctor', '--json')).json().find((x) => x.action === 'backup');
  assert.ok(listed.bytes >= 1000, `${listed.bytes}`);
});

// A seeded run of 500 operations; then every owner is dead and the clock is past the session ttl.
test('soak: after every owner is gone, only slots with unsaved work or a closed pull request stay', (t) => {
  const size = 5;
  const config = { size, base: 'main', claimGraceSeconds: 600, sessionTtlSeconds: 43200 };
  const fx = fixture(t, config);
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  Object.assign(process.env, {
    PATH: `${path.join(fx.parent, 'bin')}${path.delimiter}${process.env.PATH}`, GH_FAKE_STATE: path.join(fx.parent, 'gh-state.json'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GO_GETTER_TEST_MODE: '1', GO_GETTER_POOL_CONFIG: JSON.stringify(config),
  });
  delete process.env.GO_GETTER_SESSION;
  // A shell `gh` in place of the fixture's Node one, which costs more than the pool does over 500 operations.
  const closedFile = path.join(fx.parent, 'closed');
  const shim = path.join(fx.parent, 'bin', 'gh');
  rmSync(shim); // a link to the shared fake: writing through it would change that file
  writeFileSync(closedFile, '');
  writeFileSync(shim, `#!/bin/sh\nif grep -qxF -- "$4" '${closedFile}'; then echo '[{"number":1,"state":"CLOSED","headRefOid":"0","mergedAt":null}]'; else echo '[]'; fi\n`, { mode: 0o755 });

  let seed = 16;
  const random = (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const dead = deadPid();
  const closed = new Set();
  const tried = (fn) => { try { fn(); } catch { /* a refusal is one of the outcomes */ } };
  const claimed = () => Array.from({ length: size }, (_, i) => i + 1)
    .map((n) => ({ n, dir: fx.slot(n), lease: readLease(fx.main, `pool-0${n}`) }))
    .filter((s) => s.lease && existsSync(s.dir));
  const pick = () => { const all = claimed(); return all.length ? all[random(all.length)] : null; };

  for (let i = 0; i < 500; i++) {
    const op = random(20);
    const s = pick();
    if (op < 3) tried(() => acquire(fx.main, { branch: `feat/s${i}` }));
    else if (op < 5) tried(() => acquire(fx.main, { session: random(2) ? `s${i}` : `drive-p-WP1-${dead}` }));
    else if (op === 5 && s) fx.write(s.dir, `f${i}.txt`);
    else if (op === 6 && s) fx.commit(s.dir, `c${i}.txt`, `${i}\n`);
    else if (op === 7 && s?.lease.branch) {
      fx.commit(s.dir, `p${i}.txt`, `${i}\n`);
      tried(() => fx.git(s.dir, 'push', '-q', 'origin', `HEAD:refs/heads/${s.lease.branch}`));
      if (!random(3)) {
        closed.add(s.lease.branch);
        writeFileSync(closedFile, `${[...closed].join('\n')}\n`);
      }
    } else if (op === 8 || op === 9) {
      if (s) tried(() => release(fx.main, `pool-0${s.n}`, { backup: random(4) === 0 }));
    } else if (op === 10 && s?.lease.session) tried(() => endSession(fx.main, s.lease.session));
    else if (op === 11 || op === 12) reap(fx.main);
    else if (op === 13 && !random(3)) doctor(fx.main);
    else if (op === 14 && !random(3)) fx.run(['pool', 'acquire', '--branch', `feat/x${i}`], { env: { GO_GETTER_POOL_CRASH: 'after-pending' } });
    else if (op === 15 && s?.lease.branch && !random(3)) rmSync(fx.leaseFile(s.n));
    else if (op === 16 && s && !random(20)) rmSync(s.dir, { recursive: true, force: true });
    else if (op === 17) writeFileSync(path.join(path.dirname(fx.leaseFile(1)), `pool-0${random(size) + 1}.json.tmp`), '{');
    else if (op === 18 && !random(3)) advanceBase(fx, `m${i}.txt`);
    else if (s) tried(() => release(fx.main, `pool-0${s.n}`));
    else tried(() => acquire(fx.main, { session: `s${i}` }));
  }

  process.env.GO_GETTER_CLOCK_OFFSET_MS = String(10 * DAY);
  doctor(fx.main);
  const last = reap(fx.main);
  doctor(fx.main);

  const count = (cwd, ref) => Number(fx.git(cwd, 'rev-list', '--count', ref, '--not', 'origin/main', '--remotes'));
  const seen = {};
  for (let n = 1; n <= size; n++) {
    const slot = `pool-0${n}`;
    const s = classify(fx.main, poolConfig(fx.main), n);
    const keep = last.find((r) => r.slot === slot)?.keep;
    const onBranch = s.lease?.branch ? count(fx.main, `refs/heads/${s.lease.branch}`) : 0;
    let want;
    if (!existsSync(s.dir)) want = s.lease ? 'missing-dir' : 'cold';
    else if (closed.has(s.lease?.branch)) want = 'closed-unmerged';
    else if (fx.git(s.dir, 'status', '--porcelain', '-uall') || count(s.dir, 'HEAD') || onBranch) want = 'orphaned';
    else want = 'free';
    if (want === 'missing-dir') assert.ok(onBranch > 0, `${slot}: a lease with no directory holds nothing`);
    const got = s.state === 'claimed' ? keep : s.state === 'unmanaged' ? `unmanaged: ${s.reason}` : s.state;
    assert.equal(got, want, `${slot}: ${JSON.stringify(s)}`);
    seen[want] = (seen[want] ?? 0) + 1;
  }
  assert.ok(seen.free || seen.cold, JSON.stringify(seen));
  assert.deepEqual(readdirSync(path.dirname(fx.leaseFile(1))).filter((f) => !/^pool-\d+\.json$/.test(f)), []);
  assert.ok(!existsSync(path.join(fx.main, '.git', 'go-getter-worktree.lock')));
});
