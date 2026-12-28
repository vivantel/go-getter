// `/clear` ends a session and starts another one in the same terminal (cold review of the review fixes, N1, N2 and N4): the new one
// takes over an empty slot instead of a further one, and is not locked out of the branch it was working on.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const refused = (r, text) => { assert.equal(r.code, 1, r.out); if (text) assert.match(r.err, text); };
const only = () => poolFixture({ config: { only: 'on' } });
const host = (id) => ({ env: { CLAUDE_CODE_SESSION_ID: id } });
const hook = (verb, session, more = {}, { cwd = fx.main, project = fx.main, seconds = 0 } = {}) => ok(fx.run(['hook', verb, '--host', 'claude-code', '--project', project], {
  cwd,
  env: { GO_GETTER_POOL_NO_BG: '1', CLAUDE_PROJECT_DIR: project, GO_GETTER_CLOCK_OFFSET_MS: String(seconds * 1000) },
  input: JSON.stringify({ session_id: session, cwd, ...more }),
}));
const start = (session, source = 'startup', opts) => hook('session-start', session, { source }, opts);
const end = (session, reason = 'clear', opts) => hook('session-end', session, { reason }, opts);
const clear = (from, to, opts) => { end(from, 'clear', opts); return start(to, 'clear', opts); };
const leases = () => [1, 2, 3].map((n) => fx.readLease(n)).filter(Boolean);
const task = ['worktree', 'new', 'task', '--branch', 'feat/task'];

test('cleared four times, the terminal keeps one slot', () => {
  fx = only();
  start('S1');
  for (let i = 1; i <= 4; i++) assert.match(clear(`S${i}`, `S${i + 1}`).out, /pool-01/);
  assert.deepEqual(leases().map((l) => l.session), ['S5']);
});

for (const [kind, make] of [['an uncommitted file', (dir) => fx.write(dir, 'wip.txt')], ['an unpushed commit', (dir) => fx.commit(dir, 'a.txt', 'a\n')]]) {
  test(`a cleared unnamed slot with ${kind} is not handed on`, () => {
    fx = only();
    start('S1');
    make(fx.slot(1));
    assert.match(clear('S1', 'S2').out, /pool-02/);
    assert.equal(fx.readLease(1).session, 'S1');
  });
}

test('a new terminal, a late start and a switched session take nothing', () => {
  fx = only();
  start('S1');
  end('S1');
  assert.match(start('T').out, /pool-02/);
  assert.match(start('S2', 'clear', { seconds: 61 }).out, /pool-03/);
  end('T', 'resume');
  assert.equal(fx.readLease(2).cleared, undefined);
  assert.equal(fx.readLease(1).session, 'S1');
});

test('a session that comes back takes its mark with it', () => {
  fx = only();
  start('S1');
  end('S1');
  start('S1', 'resume');
  assert.match(start('S2', 'clear').out, /pool-02/);
  assert.equal(fx.readLease(1).session, 'S1');
});

test('a clear run inside the slot hands it on with what it holds', () => {
  fx = only();
  start('S1');
  fx.write(fx.slot(1), 'wip.txt');
  clear('S1', 'S2', { cwd: fx.slot(1) });
  assert.deepEqual(leases().map((l) => l.session), ['S2']);
  assert.ok(existsSync(path.join(fx.slot(1), 'wip.txt')));
});

test('after clears the terminal resumes and releases its clean named branch, and another session does not', () => {
  fx = poolFixture();
  ok(fx.run(task, host('S1')));
  clear('S1', 'S2');
  clear('S2', 'S3');
  refused(fx.run(task, host('T')), /another session/);
  refused(fx.run(['pool', 'release', 'pool-01'], host('T')), /held by another session/);
  ok(fx.run(['pool', 'release', 'pool-01'], host('S3')));
  ok(fx.run(task, host('S3')));
  clear('S3', 'S4');
  ok(fx.run(task, host('S4')));
  assert.equal(fx.readLease(1).session, 'S4');
  assert.equal(fx.readLease(1).cleared, undefined);
});

test('after a clear the named branch with uncommitted work is still refused', () => {
  fx = poolFixture();
  ok(fx.run(task, host('S1')));
  fx.write(fx.slot(1), 'wip.txt');
  clear('S1', 'S2');
  refused(fx.run(task, host('S2')), /1 changed file/);
});

test('a session started in another repository is handed its slot over too', () => {
  fx = poolFixture();
  const other = path.join(fx.parent, 'coordinator');
  mkdirSync(path.join(other, '.go-getter'), { recursive: true });
  fx.git(other, 'init', '-q');
  const there = { cwd: other, project: other };
  ok(fx.run(task, host('S1')));
  hook('pre-tool', 'S1', { tool_name: 'Bash', tool_input: { command: `ls ${fx.slot(1)}/` } }, there);
  clear('S1', 'S2', there);
  ok(fx.run(task, host('S2')));
});

test('N4: a session does not release a slot that a tool call recorded for somebody else', () => {
  fx = poolFixture();
  ok(fx.run(task));
  hook('pre-tool', 'BY', { tool_name: 'Bash', tool_input: { command: 'ls' } }, { cwd: fx.slot(1) });
  refused(fx.run(['pool', 'release', 'pool-01'], host('C')), /held by another session/);
  ok(fx.run(['pool', 'release', 'pool-01']));
});

test('a second terminal clearing within the minute does not become an heir of a slot already taken up', () => {
  fx = poolFixture();
  ok(fx.run(task, host('S1')));
  clear('S1', 'S2');
  clear('T1', 'T2');
  refused(fx.run(['pool', 'release', 'pool-01'], host('T2')), /held by another session/);
  refused(fx.run(task, host('T2')), /another session/);
  ok(fx.run(task, host('S2')));
});
