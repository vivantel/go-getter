// WP18 (project hooks and the main checkout): the on-claim and on-release commands, main checkout sync, and warming of created slots.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { poolFixture } from './helpers/pool-fixture.mjs';

const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
};

// A pool whose project answers are forced on every call; `answers` gets the fixture, so commands can point beside it.
function project(t, answers = () => ({}), config = {}) {
  const base = { size: 2, warm: 0, ...config };
  const fx = poolFixture({ config: base });
  t.after(() => fx.cleanup());
  const env = (more = {}) => ({ GO_GETTER_POOL_CONFIG: JSON.stringify({ ...base, base: fx.base, ...answers(fx) }), ...more });
  const run = (args, opts = {}) => fx.run(['pool', ...args], { ...opts, env: env(opts.env) });
  const ok = (...args) => {
    const got = run(args);
    assert.equal(got.code, 0, got.err);
    return got;
  };
  const log = () => (existsSync(path.join(fx.parent, 'log')) ? readFileSync(path.join(fx.parent, 'log'), 'utf8').trim().split('\n') : []);
  return { fx, env, run, ok, log };
}

// Records each event and keeps a cache per slot, made on claim and deleted on release.
const cacheHooks = (fx) => {
  const say = (event) => `echo "${event} $GO_GETTER_POOL_SLOT $GO_GETTER_POOL_BRANCH $GO_GETTER_POOL_EPOCH $GO_GETTER_POOL_HOW" >> ${fx.parent}/log`;
  return { onClaim: `${say('claim')}; touch ${fx.parent}/cache-$GO_GETTER_POOL_SLOT`, onRelease: `${say('release')}; rm -f ${fx.parent}/cache-$GO_GETTER_POOL_SLOT` };
};

test('a project records a claim and a release and deletes a per-slot cache through the answers alone', (t) => {
  const { fx, ok, log } = project(t, cacheHooks);
  const before = Math.floor(Date.now() / 1000);
  ok('acquire', '--branch', 'feat/a');
  const { epoch } = fx.readLease(1);
  assert.ok(epoch >= before && epoch <= before + 60, `epoch ${epoch}`);
  assert.equal(existsSync(path.join(fx.parent, 'cache-pool-01')), true);
  ok('release', 'pool-01');
  assert.equal(existsSync(path.join(fx.parent, 'cache-pool-01')), false);
  assert.deepEqual(log(), [`claim pool-01 feat/a ${epoch} `, `release pool-01 feat/a ${epoch} released`]);
});

test('a forced release, a reap, a session end and a lease whose directory is gone each run the release command', (t) => {
  const { fx, ok, log } = project(t, cacheHooks);
  const releases = () => log().filter((l) => l.startsWith('release')).map((l) => l.split(' ').filter(Boolean).at(-1));
  ok('acquire', '--branch', 'feat/a');
  fx.write(fx.slot(1), 'dirty.txt');
  ok('release', 'pool-01', '--force');
  ok('acquire', '--branch', 'feat/b');
  fx.commit(fx.slot(1), 'b.txt', 'b\n');
  fx.git(fx.slot(1), 'push', '-q', '-u', 'origin', 'feat/b');
  fx.squashOntoBase('feat/b');
  fx.run(['pool', 'reap', '--sync'], { env: { GO_GETTER_CLOCK_OFFSET_MS: String(48 * 3600e3), GO_GETTER_POOL_CONFIG: JSON.stringify({ size: 2, warm: 0, base: fx.base, ...cacheHooks(fx) }) } });
  ok('acquire', '--session', 's1');
  ok('end-session', 's1');
  ok('acquire', '--session', 's2');
  fx.git(fx.main, 'worktree', 'remove', '--force', fx.slot(1));
  ok('doctor');
  assert.deepEqual(releases(), ['forced', 'reaped', 'ended', 'reaped']);
});

test('a failing or hanging command never blocks a claim or a release, and what it started is stopped', async (t) => {
  const { fx, run } = project(t, (f) => ({ onClaim: 'exit 3', onRelease: `(sleep 3; touch ${f.parent}/late) & sleep 30` }));
  const fast = { GO_GETTER_POOL_HOOK_TIMEOUT_MS: '500' };
  const claimed = run(['acquire', '--branch', 'feat/a', '--json'], { env: fast });
  assert.equal(claimed.code, 0, claimed.err);
  assert.equal(claimed.json().slot, 'pool-01');
  assert.match(claimed.err, /pool-on-claim.*pool-01/);
  const started = Date.now();
  const released = run(['release', 'pool-01'], { env: fast });
  assert.equal(released.code, 0, released.err);
  assert.match(released.err, /pool-on-release.*timed out/);
  assert.ok(Date.now() - started < 15000);
  assert.equal(fx.readLease(1), null);
  assert.equal(run(['acquire', '--branch', 'feat/b', '--json']).json().slot, 'pool-01', 'handed out again after the timeout');
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(existsSync(path.join(fx.parent, 'late')), false);
});

test('a slot is not handed out again while its release command runs, outside the lock', async (t) => {
  const hooks = (fx) => ({ onRelease: `touch ${fx.parent}/started; i=0; while [ ! -e ${fx.parent}/go ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done` });
  const { fx, env, run, ok } = project(t, hooks);
  t.after(() => { try { writeFileSync(path.join(fx.parent, 'go'), ''); } catch { /* already gone */ } });
  ok('acquire', '--branch', 'feat/a');
  const releasing = fx.start(['pool', 'release', 'pool-01'], { env: env() });
  await until(() => existsSync(path.join(fx.parent, 'started')));
  const status = ok('status', '--json').json();
  assert.equal(status.slots[0].releasing, true);
  assert.equal(status.available, 1);
  assert.equal(ok('acquire', '--branch', 'feat/b', '--json').json().slot, 'pool-02');
  const full = run(['acquire', '--branch', 'feat/c']);
  assert.equal(full.code, 1);
  assert.match(full.err, /releasing/);
  assert.match(run(['release', 'pool-01']).err, /releasing/);
  assert.match(run(['adopt', 'pool-01', '--session', 's1']).err, /releasing/);
  writeFileSync(path.join(fx.parent, 'go'), '');
  assert.equal((await releasing).code, 0);
  assert.equal(ok('acquire', '--branch', 'feat/c', '--json').json().slot, 'pool-01');
});

test('pool-sync-main moves only a detached, clean main checkout to the base, and only when on', (t) => {
  let syncMain;
  const { fx, ok } = project(t, () => ({ syncMain }));
  const tip = () => fx.git(fx.main, 'rev-parse', `origin/${fx.base}`);
  const head = () => fx.git(fx.main, 'rev-parse', 'HEAD');
  const old = head();
  const next = fx.commit(fx.main, 'next.txt', 'next\n');
  fx.git(fx.main, 'push', '-q', 'origin', fx.base);
  fx.git(fx.main, 'checkout', '-q', '--detach', old);
  ok('warm', '--sync');
  assert.equal(head(), old, 'off by default');
  syncMain = 'on';
  fx.write(fx.main, 'README.md', 'mine\n');
  ok('warm', '--sync');
  assert.equal(head(), old, 'a changed file stays');
  fx.git(fx.main, 'checkout', '-q', '--', 'README.md');
  const own = fx.commit(fx.main, 'own.txt', 'own\n');
  ok('warm', '--sync');
  assert.equal(head(), own, 'a commit of its own stays');
  fx.git(fx.main, 'checkout', '-q', '--detach', old);
  ok('warm', '--sync');
  assert.equal(head(), tip());
  assert.equal(head(), next);
  fx.git(fx.main, 'switch', '-q', '-c', 'feat/here', old);
  ok('warm', '--sync');
  assert.equal(head(), old, 'a branch checkout stays');
});

test('acquire warms the slot it creates, once', (t) => {
  const { fx, ok, log } = project(t, (f) => ({ warmCommand: `echo warm $(basename $PWD) >> ${f.parent}/log` }));
  ok('acquire', '--branch', 'feat/a');
  assert.deepEqual(log(), ['warm pool-01']);
  ok('release', 'pool-01');
  ok('acquire', '--branch', 'feat/b');
  assert.deepEqual(log(), ['warm pool-01'], 'a slot that was already there is not warmed again');
});

test('a failed warm command marks the slot and is retried', (t) => {
  const { fx, ok } = project(t, (f) => ({ warmCommand: `test -e ${f.parent}/fixed && touch ${f.parent}/warmed` }), { warm: 1 });
  const first = () => ok('status', '--json').json().slots[0];
  const failed = ok('warm', '--sync');
  assert.match(failed.err, /warm command failed in pool-01/);
  assert.equal(first().warmFailed, true);
  writeFileSync(path.join(fx.parent, 'fixed'), '');
  ok('warm', '--sync');
  assert.equal(existsSync(path.join(fx.parent, 'warmed')), true);
  assert.equal(first().warmFailed, undefined);
});

test('a slot claimed while another warm runs is warmed by that warm', async (t) => {
  const { fx, env, ok, log } = project(t, (f) => ({ warmCommand: `echo $(basename $PWD) >> ${f.parent}/log; i=0; while [ ! -e ${f.parent}/go ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done` }), { warm: 1 });
  const warming = fx.start(['pool', 'warm', '--sync'], { env: env() });
  await until(() => log().length === 1);
  ok('acquire', '--branch', 'feat/a');
  assert.deepEqual(log(), ['pool-01']);
  writeFileSync(path.join(fx.parent, 'go'), '');
  assert.equal((await warming).code, 0);
  assert.deepEqual(log(), ['pool-01', 'pool-02']);
});
