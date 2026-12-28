// WP18: the project's commands outlive their caller, hooks do not wait for them, and a slot with a command running is left alone.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { poolFixture } from './helpers/pool-fixture.mjs';

const hooksModule = pathToFileURL(fileURLToPath(new URL('../src/pool/hooks.mjs', import.meta.url))).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(50);
  }
};
// Waits for `<parent>/go`, for at most 20 s.
const gate = (parent) => `i=0; while [ ! -e ${parent}/go ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done`;

function project(t, answers) {
  const base = { size: 2, warm: 0 };
  const fx = poolFixture({ config: base });
  const config = JSON.stringify({ ...base, base: fx.base, ...answers(fx) });
  const env = (more = {}) => ({ GO_GETTER_POOL_CONFIG: config, ...more });
  const at = (name) => path.join(fx.parent, name);
  t.after(async () => {
    writeFileSync(at('go'), '');
    await sleep(300);
    fx.cleanup();
  });
  const run = (args, more) => fx.run(['pool', ...args], { env: env(more) });
  const ok = (...args) => {
    const got = run(args);
    assert.equal(got.code, 0, got.err);
    return got;
  };
  const lines = () => (existsSync(at('log')) ? readFileSync(at('log'), 'utf8').trim().split('\n') : []);
  // A host hook, in a process of its own as the host runs it.
  const hook = (name, payload) => execFileSync(process.execPath, ['--input-type=module', '-e', `import { ${name} } from '${hooksModule}'; ${name}(${JSON.stringify(fx.main)}, ${JSON.stringify(payload)});`], { env: { ...process.env, ...env(), GO_GETTER_TEST_MODE: '1', GO_GETTER_POOL_NO_BG: '1' }, timeout: 60000 });
  return { fx, env, run, ok, at, lines, hook };
}

test('a release command keeps its time limit when its caller is killed', async (t) => {
  const { fx, env, ok, at } = project(t, (f) => ({ onRelease: `touch ${f.parent}/started; (sleep 4; touch ${f.parent}/late) & sleep 30` }));
  ok('acquire', '--branch', 'feat/a');
  const releasing = fx.start(['pool', 'release', 'pool-01'], { env: env({ GO_GETTER_POOL_HOOK_TIMEOUT_MS: '1500' }) });
  await until(() => existsSync(at('started')));
  releasing.child.kill('SIGKILL');
  await releasing;
  assert.equal(ok('status', '--json').json().slots[0].releasing, true);
  await sleep(4500);
  assert.equal(existsSync(at('late')), false);
  assert.equal(ok('status', '--json').json().slots[0].releasing, undefined);
});

test('every queued release command runs when the caller is killed during the first', async (t) => {
  const { fx, env, ok, at, lines } = project(t, (f) => ({ onRelease: `echo $GO_GETTER_POOL_SLOT >> ${f.parent}/log; ${gate(f.parent)}` }));
  ok('acquire', '--branch', 'feat/a', '--session', 's1');
  ok('acquire', '--branch', 'feat/b', '--session', 's1');
  for (const n of [1, 2]) fx.git(fx.slot(n), 'push', '-q', '-u', 'origin', 'HEAD');
  const ending = fx.start(['pool', 'end-session', 's1'], { env: env() });
  await until(() => lines().length === 1);
  ending.child.kill('SIGKILL');
  await ending;
  assert.deepEqual(ok('status', '--json').json().slots.map((s) => s.releasing), [true, true]);
  writeFileSync(at('go'), '');
  await until(() => lines().length === 2);
  assert.deepEqual(lines(), ['pool-01', 'pool-02']);
});

test('the session end hook does not wait for the release command', async (t) => {
  const { fx, ok, at, hook } = project(t, (f) => ({ onRelease: `${gate(f.parent)}; touch ${f.parent}/released` }));
  ok('acquire', '--session', 's1');
  const started = Date.now();
  hook('poolSessionEnd', { session_id: 's1' });
  assert.ok(Date.now() - started < 10000);
  assert.equal(fx.readLease(1), null);
  assert.equal(existsSync(at('released')), false);
  assert.equal(ok('status', '--json').json().slots[0].releasing, true);
  writeFileSync(at('go'), '');
  await until(() => existsSync(at('released')));
});

test('session start waits for neither the claim command nor the warm command', async (t) => {
  const { fx, at, lines, hook } = project(t, (f) => ({ only: true, onClaim: `${gate(f.parent)}; echo claim >> ${f.parent}/log`, warmCommand: `echo warm >> ${f.parent}/log` }));
  const started = Date.now();
  hook('poolSessionStart', { session_id: 's1' });
  assert.ok(Date.now() - started < 10000);
  assert.equal(fx.readLease(1).session, 's1');
  assert.deepEqual(lines(), []);
  writeFileSync(at('go'), '');
  await until(() => lines().length === 2);
  assert.deepEqual(lines(), ['claim', 'warm']);
});

for (const [kind, answer] of [['warming', 'warmCommand'], ['claiming', 'onClaim']]) {
  test(`reap, a session end and release leave a ${kind} slot alone`, async (t) => {
    const { fx, env, run, ok, at } = project(t, (f) => ({ [answer]: `touch ${f.parent}/started; ${gate(f.parent)}` }));
    const acquiring = fx.start(['pool', 'acquire', '--session', 's1'], { env: env() });
    await until(() => existsSync(at('started')));
    fx.write(fx.slot(1), 'node_modules/kept');
    const later = { GO_GETTER_CLOCK_OFFSET_MS: String(48 * 3600e3) };
    const [reaped] = run(['reap', '--sync', '--json'], later).json();
    assert.equal(reaped.action, 'keep');
    assert.equal(reaped.keep, kind);
    const ended = run(['end-session', 's1']);
    assert.match(ended.out, new RegExp(kind));
    assert.match(run(['release', 'pool-01', '--force']).err, new RegExp(kind));
    assert.equal(fx.readLease(1).session, 's1');
    writeFileSync(at('go'), '');
    assert.equal((await acquiring).code, 0);
    ok('release', 'pool-01', '--expect', '-'); // this caller is not session s1
  });
}
