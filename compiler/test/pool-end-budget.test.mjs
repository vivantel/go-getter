// A host gives the session end very little time (review of the pool, PERF-1): the end is recorded first and the slot freed by a
// process the hook does not wait for, and the rendered hook asks for more time.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { poolFixture } from './helpers/pool-fixture.mjs';
import claudeCode from '../src/hosts/claude-code.mjs';

let fx;
afterEach(() => fx?.cleanup());
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const end = (env = {}) => fx.run(['hook', 'session-end', '--host', 'claude-code', '--project', fx.main], { env, input: JSON.stringify({ session_id: 's1', cwd: fx.main }) });
const claim = () => ok(fx.run(['pool', 'acquire', '--session', 's1']));

test('a session end cut off right after it was recorded is finished by reap', () => {
  fx = poolFixture();
  claim();
  assert.equal(end({ GO_GETTER_POOL_CRASH: 'end-recorded' }).code, 99);
  assert.ok(fx.readLease(1), 'nothing is freed yet');
  ok(fx.run(['pool', 'reap', '--sync']));
  assert.equal(fx.readLease(1), null);
});

test('the hook returns before the slot is freed', async () => {
  fx = poolFixture();
  claim();
  const hook = path.join(fx.main, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\nsleep 5\n');
  chmodSync(hook, 0o755);
  const r = ok(end());
  assert.match(r.err, /pool-01.*in the background/);
  assert.ok(fx.readLease(1), 'the hook did not wait for the checkout');
  const until = Date.now() + 90000;
  while (fx.readLease(1) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fx.readLease(1), null);
});

test('the session end hook of the host is rendered with a time limit', () => {
  const entry = { hooks: [{ type: 'command', command: 'go-getter hook session-end' }] };
  const { config } = claudeCode.hookSettings({ current: {}, plugin: null, events: { preTool: null, postTool: null, sessionStart: null, sessionEnd: entry, stop: null } });
  assert.equal(config.hooks.SessionEnd[0].hooks[0].timeout, 60);
});
