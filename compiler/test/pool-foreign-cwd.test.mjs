// Heartbeats and session ends across repositories (review of the pool, ADV-2): a session started in one repository and working on
// another's slot by path keeps that slot alive, and its end releases it.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };

function setup() {
  fx = poolFixture();
  const other = path.join(fx.parent, 'coordinator');
  mkdirSync(path.join(other, '.go-getter'), { recursive: true });
  fx.git(other, 'init', '-q');
  ok(fx.pool('acquire', '--branch', 'feat/task', '--session', 'A'));
  const hook = (verb, payload, minutes = 0, cwd = other) => ok(fx.run(['hook', verb, '--host', 'claude-code', '--project', cwd], {
    cwd,
    env: { GO_GETTER_CLOCK_OFFSET_MS: String(minutes * 60e3), GO_GETTER_POOL_NO_BG: '1', CLAUDE_PROJECT_DIR: other },
    input: JSON.stringify({ session_id: 'A', cwd, ...payload }),
  }));
  const beatAt = () => Date.parse(fx.readLease(1).heartbeatAt);
  const after = (minutes) => beatAt() > Date.now() + (minutes - 5) * 60e3;
  return { other, hook, after };
}

test('a file path or a cd target in another repository\'s slot beats it', () => {
  const { hook, after } = setup();
  hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(fx.slot(1), 'a.txt') } }, 70);
  assert.ok(after(70), 'the edit beats the slot');
  hook('pre-tool', { tool_name: 'Bash', tool_input: { command: `cd ${fx.slot(1)} && npm test` } }, 140);
  assert.ok(after(140), 'the cd target beats the slot');
});

test('once seen, a call with no path keeps the session\'s slot alive, and the session end releases it', () => {
  const { hook, after } = setup();
  hook('pre-tool', { tool_name: 'Bash', tool_input: { command: `ls ${fx.slot(1)}/` } }, 10);
  hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm view left-pad' } }, 70);
  assert.ok(after(70), 'the index of pools the session holds');
  const end = hook('session-end', {}, 71);
  assert.match(end.err, /pool-01 was finished and is released/);
  assert.equal(fx.readLease(1), null);
});

test('a session whose shell moved into the other repository is still found from where it started', () => {
  const { hook, after } = setup();
  hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'git status' } }, 10, fx.slot(1));
  hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm view left-pad' } }, 70);
  assert.ok(after(70));
});
