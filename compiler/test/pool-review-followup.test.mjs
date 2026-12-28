// The findings of the adversarial review of the pool follow-up (F1 to F7).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const refused = (r, text) => { assert.equal(r.code, 1, r.out); if (text) assert.match(r.err, text); };
const host = (id, more = {}) => ({ env: { CLAUDE_CODE_SESSION_ID: id, ...more } });
const task = ['worktree', 'new', 'task', '--branch', 'feat/task'];
const acquire = ['pool', 'acquire', '--branch', 'feat/task'];
const advanceBase = () => {
  fx.commit(fx.main, 'other.txt', 'o\n', 'feat: other');
  fx.git(fx.main, 'push', '-q', 'origin', 'HEAD:main');
};

// F1: subagents share the host's id, so it never hands over a slot that holds work.
for (const [kind, make] of [['an uncommitted file', (dir) => fx.write(dir, 'wip.txt')], ['an unpushed commit', (dir) => fx.commit(dir, 'a.txt', 'a\n')]]) {
  test(`F1: the host id alone does not get a slot with ${kind}, a session named by the caller does`, () => {
    fx = poolFixture();
    ok(fx.run(task, host('S')));
    make(fx.slot(1));
    refused(fx.run(task, host('S')), /already holds feat\/task with/);
    refused(fx.run(acquire, host('S')), /already holds feat\/task with/);
    ok(fx.run([...task, '--session', 'S'], host('S')));
    ok(fx.run([...acquire, '--session', 'S']));
    ok(fx.run(acquire, { env: { GO_GETTER_SESSION: 'S' } }));
  });
}

// F2: a cleared or switched session still has its shell, and maybe work, in the slot.
for (const reason of ['clear', 'resume']) {
  test(`F2: a session end with reason ${reason} leaves a clean and a dirty slot as they are`, () => {
    fx = poolFixture();
    ok(fx.run(task, host('S')));
    ok(fx.run(['worktree', 'new', 'two', '--branch', 'feat/two'], host('S')));
    fx.write(fx.slot(2), 'wip.txt');
    const before = [fx.readLease(1), fx.readLease(2)];
    const end = (why) => ok(fx.run(['hook', 'session-end', '--host', 'claude-code', '--project', fx.main], { env: { GO_GETTER_POOL_NO_BG: '1' }, input: JSON.stringify({ session_id: 'S', cwd: fx.main, reason: why }) }));
    end(reason);
    // Nothing but the mark a clear leaves for the session that follows (pool-clear.test.mjs).
    assert.deepEqual([fx.readLease(1), fx.readLease(2)].map(({ cleared, ...lease }) => lease), before);
    end('prompt_input_exit');
    assert.equal(fx.readLease(1), null);
    assert.ok(fx.readLease(2).ended);
  });
}

// F3: what had landed before this claim says nothing about the work started since.
for (const [style, land] of [
  ['squash merge', () => fx.squashOntoBase('feat/task')],
  ['fast-forward', () => fx.git(fx.slot(1), 'push', '-q', 'origin', 'HEAD:main')],
]) {
  test(`F3: a branch resumed after its ${style} keeps the new uncommitted work`, () => {
    fx = poolFixture();
    ok(fx.run(task, host('S')));
    fx.commit(fx.slot(1), 'a.txt', 'a\n');
    fx.git(fx.slot(1), 'push', '-q', 'origin', 'feat/task');
    land();
    fx.git(fx.main, 'fetch', '-q', 'origin');
    ok(fx.run(['pool', 'release', 'pool-01', '--expect', 'feat/task'], host('S')));
    fx.git(fx.main, 'pull', '-q', '--ff-only');
    advanceBase();
    ok(fx.run(task, host('S')));
    fx.write(fx.slot(1), 'followup.js');
    const r = ok(fx.run(['pool', 'reap', '--sync', '--json'], { env: { GO_GETTER_CLOCK_OFFSET_MS: String(2 * 3600e3) } })).json()[0];
    assert.equal(r.action, 'keep', JSON.stringify(r));
    assert.equal(r.keep, 'orphaned');
    assert.ok(existsSync(path.join(fx.slot(1), 'followup.js')));
  });
}

const bystander = (session) => ok(fx.run(['hook', 'pre-tool', '--host', 'claude-code', '--project', fx.main], { env: { GO_GETTER_POOL_NO_BG: '1' }, input: JSON.stringify({ session_id: session, cwd: fx.slot(1), tool_name: 'Bash', tool_input: { command: 'ls' } }) }));

test('F4: a session recorded from a tool call does not lock the slot against a caller with no id', () => {
  fx = poolFixture();
  ok(fx.run(task));
  bystander('BY');
  assert.equal(fx.readLease(1).sessionFrom, 'call');
  ok(fx.run(task));
  ok(fx.run(['pool', 'release'], { cwd: fx.slot(1) }));
});

test('F5: an adopted slot can be resumed by the host session that adopted it, and its session end does not free it', () => {
  fx = poolFixture();
  fx.freeSlot(1);
  fx.git(fx.slot(1), 'switch', '-qc', 'feat/task');
  ok(fx.run(['pool', 'adopt', 'pool-01'], host('A')));
  assert.equal(fx.readLease(1).session, 'A');
  assert.equal(fx.readLease(1).sessionFrom, 'call');
  ok(fx.run(['pool', 'end-session', 'A']));
  assert.ok(fx.readLease(1), 'adopting is not working in it');
  refused(fx.run(task, host('B')), /another session/);
  ok(fx.run(task, host('A')));
});

test('F7: a detached commit that only changes whitespace is not landed', () => {
  fx = poolFixture();
  ok(fx.run(task, host('S')));
  const dir = fx.slot(1);
  fx.commit(dir, 'a.py', 'if x:\n    y()\n    z()\n');
  fx.git(dir, 'push', '-q', 'origin', 'feat/task');
  fx.squashOntoBase('feat/task');
  ok(fx.run(['pool', 'status'])); // the squash is known to the checkout
  fx.git(dir, 'switch', '-q', '--detach');
  fx.commit(dir, 'a.py', 'if x:\n    y()\nz()\n', 'fix: dedent');
  refused(fx.run(['pool', 'release', 'pool-01'], host('S')), /exists nowhere else/);
});
