import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkHandoff, evaluateSubagentStop, respondSubagentStop, parentCheck, WORKER_LINES, REVIEWER_LINES } from '../src/handoff.mjs';
import { evaluatePostTool, REDACTED } from '../src/hook.mjs';
import { startRun, activeRun } from '../src/runs/record.mjs';
import { hostOp } from '../src/hosts/registry.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin/go-getter.mjs');
// Built at runtime: no token appears literally in this file.
const TOKEN = ['gh', 'p_'].join('') + 'Ab12'.repeat(9);
const EMAIL = ['jane.roe', 'example.org'].join('@');

const GOOD = ['result: DONE', 'proven: node --test compiler/test/x.test.mjs=0', 'failing: none', 'files: compiler/src/x.mjs', 'next: none'].join('\n');
const filler = (n) => Array.from({ length: n }, (_, i) => `note ${i + 1}: more`);
const reviewer = (n) => ['PASS', ...Array.from({ length: n - 1 }, (_, i) => `src/a.mjs:${i + 1}, nit, finding ${i + 1}`)].join('\n');

// A project with an active run, its run store in the project's own temp dir. `pii` adopts PII masking of email.
function project({ run = true, pii = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-handoff-'));
  const env = { ...process.env, GO_GETTER_HOME: path.join(dir, '.home') };
  mkdirSync(path.join(dir, 'docs/guardrails'), { recursive: true });
  if (pii) {
    writeFileSync(path.join(dir, 'docs/guardrails/pii-masked.md'), '---\nid: pii-masked\ntitle: pii-masked\nstatus: active\ndate: 2026-10-05\ntags: [guardrail]\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: "pii"\n      run: "builtin:redact-pii classes=email"\n---\n\n## Guardrail\n\nMask.\n');
  }
  if (run) startRun(dir, { plan: 'docs/plans/p.md', steps: ['4'] }, { env });
  return { dir, env, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const stop = (text, extra = {}) => ({ session_id: 's1', hook_event_name: 'SubagentStop', stop_hook_active: false, agent_id: 'agent-1', agent_type: 'general-purpose', last_assistant_message: text, ...extra });

test('a good worker handoff is ok', () => {
  assert.deepEqual(checkHandoff(GOOD), { ok: true, kind: 'worker', lines: 5, limit: WORKER_LINES, reasons: [] });
  assert.equal(checkHandoff(GOOD.replace('DONE', 'PARTIAL, wanted X, got Y')).ok, true);
  assert.equal(checkHandoff(GOOD.split('\n').map((l) => `- ${l}`).join('\n')).ok, true, 'list bullets are still field lines');
  assert.equal(checkHandoff(`\n${GOOD}\n\n`).lines, 5, 'blank lines are not counted');
});

test('a worker handoff over 12 lines is bad, with the count and the limit', () => {
  assert.equal(checkHandoff([GOOD, ...filler(7)].join('\n')).ok, true, '12 lines pass');
  const r = checkHandoff([GOOD, ...filler(8)].join('\n'));
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ['13 lines, limit 12']);
});

test('a missing field, a wrong result word and a line outside the field format are each named', () => {
  assert.deepEqual(checkHandoff(GOOD.replace('next: none', 'detail: none')).reasons, ['missing field next']);
  assert.deepEqual(checkHandoff('proven: a=0').reasons, ['missing field result', 'missing field next']);
  assert.deepEqual(checkHandoff(GOOD.replace('DONE', 'finished')).reasons, ['result does not start with DONE | PARTIAL | BLOCKED']);
  assert.deepEqual(checkHandoff(`${GOOD}\nI then looked at the tests and they were fine`).reasons, ['line 6 is not `field: value`']);
  assert.deepEqual(checkHandoff('').reasons, ['empty handoff']);
});

test('a reviewer reply passes at 15 lines and is bad at 16', () => {
  assert.deepEqual(checkHandoff(reviewer(15)), { ok: true, kind: 'reviewer', lines: 15, limit: REVIEWER_LINES, reasons: [] });
  assert.deepEqual(checkHandoff(reviewer(16)).reasons, ['16 lines, limit 15']);
  assert.equal(checkHandoff('BLOCK\nsrc/a.mjs:3, important, wrong branch').kind, 'reviewer');
  assert.equal(checkHandoff('result: BLOCKED, owner decision').kind, 'worker', 'BLOCKED is a worker word, not the reviewer BLOCK');
  assert.deepEqual(checkHandoff('Looks fine to me.', { kind: 'reviewer' }).reasons, ['does not start with PASS | NOTES | BLOCK']);
});

test('a good handoff lets the subagent stop; the text goes to a file and the parent gets the verdict line and the path', () => {
  const p = project();
  const d = evaluateSubagentStop(p.dir, stop(GOOD), { env: p.env, host: 'claude-code' });
  assert.equal(d.block, false);
  assert.equal(d.path, path.join('.go-getter', 'state', 'handoffs', 'agent-1.md'));
  assert.equal(readFileSync(path.join(p.dir, d.path), 'utf8'), `${GOOD}\n`);
  assert.equal(d.line, `handoff: ok, worker, 5/12 lines, ${d.path}`);
  assert.deepEqual(respondSubagentStop('claude-code', d), { code: 0, stdout: '', stderr: '' });
  p.done();
});

test('a bad handoff is sent back once with the reasons, then accepted with a warning', () => {
  const p = project();
  const bad = [GOOD.replace('next: none', 'detail: none'), ...filler(9)].join('\n');
  const first = evaluateSubagentStop(p.dir, stop(bad), { env: p.env, host: 'claude-code' });
  assert.equal(first.block, true);
  assert.match(first.reason, /missing field next; 14 lines, limit 12/);
  assert.match(first.reason, /at most 12 lines/);
  assert.deepEqual(respondSubagentStop('claude-code', first), { code: 2, stdout: '', stderr: first.reason });
  assert.equal(activeRun(p.dir, { env: p.env }).counters.handoffSentBack['agent-1'], 1);
  const second = evaluateSubagentStop(p.dir, stop(bad, { stop_hook_active: true }), { env: p.env, host: 'claude-code' });
  assert.equal(second.block, false);
  assert.equal(second.line, `handoff: bad, accepted after one send-back (missing field next; 14 lines, limit 12), worker, 14/12 lines, ${second.path}`);
  const answer = respondSubagentStop('claude-code', second);
  assert.equal(answer.code, 0);
  assert.equal(answer.stderr, second.line, 'the warning is shown, the stop is not refused');
  // Another subagent of the same run has its own count.
  assert.equal(evaluateSubagentStop(p.dir, stop(bad, { agent_id: 'agent-2' }), { env: p.env, host: 'claude-code' }).block, true);
  // A send-back answered with a good handoff is plainly ok.
  assert.equal(evaluateSubagentStop(p.dir, stop(GOOD, { agent_id: 'agent-2', stop_hook_active: true }), { env: p.env, host: 'claude-code' }).line.startsWith('handoff: ok'), true);
  p.done();
});

test('the host already continued this subagent once and the count is lost: accepted, never trapped', () => {
  const p = project();
  const d = evaluateSubagentStop(p.dir, stop('all done', { agent_id: 'agent-9', stop_hook_active: true }), { env: p.env, host: 'claude-code' });
  assert.equal(d.block, false);
  assert.match(d.line, /^handoff: bad, accepted after one send-back/);
  p.done();
});

test('a host not confirmed to refuse a subagent stop gets the warning and no refusal', () => {
  const p = project();
  const d = evaluateSubagentStop(p.dir, stop('all done'), { env: p.env, host: 'kilo' });
  assert.equal(d.block, false);
  assert.match(d.line, /^handoff: bad \(missing field result/);
  assert.equal(activeRun(p.dir, { env: p.env }).counters?.handoffSentBack, undefined);
  p.done();
});

test('without an active run no subagent is checked and nothing is written', () => {
  const p = project({ run: false });
  assert.deepEqual(evaluateSubagentStop(p.dir, stop('all done'), { env: p.env, host: 'claude-code' }), { block: false, checked: false });
  assert.equal(existsSync(path.join(p.dir, '.go-getter', 'state', 'handoffs')), false);
  p.done();
});

test('a secret-looking token is redacted in the saved file and in everything echoed', () => {
  const p = project();
  const text = GOOD.replace('failing: none', `failing: curl -H "Authorization: ${TOKEN}" returned 401`).replace('next: none', 'detail: none');
  const d = evaluateSubagentStop(p.dir, stop(text), { env: p.env, host: 'claude-code' });
  const saved = readFileSync(path.join(p.dir, d.path), 'utf8');
  assert.ok(saved.includes(REDACTED));
  assert.ok(!saved.includes(TOKEN));
  assert.ok(!JSON.stringify(d).includes(TOKEN));
  assert.equal(d.redactions, 1);
  p.done();
});

test('a `Data:` handoff is treated as the post-tool hook treats any text: no branch on the class, same redaction and masking', () => {
  const data = ['Data: confidential', GOOD, `question: ask ${EMAIL} about ${TOKEN}`].join('\n');
  assert.deepEqual(checkHandoff(data), { ok: true, kind: 'worker', lines: 7, limit: WORKER_LINES, reasons: [] });
  for (const pii of [true, false]) {
    const p = project({ pii });
    const d = evaluateSubagentStop(p.dir, stop(data), { env: p.env, host: 'claude-code' });
    const saved = readFileSync(path.join(p.dir, d.path), 'utf8');
    assert.equal(saved, `${evaluatePostTool(p.dir, { session_id: 's1', tool_name: 'Read', tool_response: data }).output}\n`, 'byte-identical to the post-tool hook on the same text');
    assert.equal(saved.includes(EMAIL), !pii, 'PII is masked exactly where the project masks it in tool output');
    assert.ok(!saved.includes(TOKEN));
    assert.match(saved, /^Data: confidential$/m);
    assert.equal(d.line.startsWith('handoff: ok'), true);
    p.done();
  }
});

test('the parent runs the same check on text it holds, without the send-back', () => {
  const p = project({ run: false });
  const d = parentCheck(p.dir, reviewer(16), { agent: 'rev/../1' });
  assert.equal(d.path, path.join('.go-getter', 'state', 'handoffs', 'rev----1.md'));
  assert.ok(!d.path.includes('..'), 'the id never leaves the handoff directory');
  assert.equal(d.line, `handoff: bad (16 lines, limit 15), reviewer, 16/15 lines, ${d.path}`);
  p.done();
});

test('go-getter hook subagent-stop refuses once through the host, then lets the subagent stop', () => {
  const p = project();
  const run = (payload) => spawnSync(process.execPath, [cli, 'hook', 'subagent-stop', '--host', 'claude-code', '--project', p.dir], { input: JSON.stringify(payload), encoding: 'utf8', env: p.env });
  const first = run(stop('I did the work.'));
  assert.equal(first.status, 2);
  assert.match(first.stderr, /missing field result/);
  const second = run(stop('I did the work.', { stop_hook_active: true }));
  assert.equal(second.status, 0);
  assert.match(second.stderr, /^handoff: bad, accepted after one send-back/);
  const good = run(stop(GOOD, { agent_id: 'agent-3' }));
  assert.equal(good.status, 0);
  assert.equal(good.stderr, '');
  const check = spawnSync(process.execPath, [cli, 'hook', 'handoff-check', '--agent', 'agent-3', '--project', p.dir], { input: GOOD, encoding: 'utf8', env: p.env });
  assert.equal(check.status, 0);
  assert.equal(check.stdout, `handoff: ok, worker, 5/12 lines, ${path.join('.go-getter', 'state', 'handoffs', 'agent-3.md')}\n`);
  p.done();
});

test('the Claude Code adapter installs SubagentStop from the subagentStop event and removes it when absent', () => {
  const entry = { hooks: [{ type: 'command', command: 'sh .go-getter/bin/go-getter hook subagent-stop --host claude-code' }] };
  const base = { preTool: null, postTool: null, sessionStart: null, sessionEnd: null, stop: null };
  const on = hostOp('claude-code', 'hookSettings', { current: {}, plugin: null, events: { ...base, subagentStop: entry } });
  assert.deepEqual(on.config.hooks.SubagentStop, [entry]);
  const off = hostOp('claude-code', 'hookSettings', { current: on.config, plugin: null, events: base });
  assert.equal(off.config.hooks?.SubagentStop, undefined);
});

test('apply installs the SubagentStop hook where hooks are on and the host can refuse a stop', async () => {
  const { hostHookOutputs } = await import('../src/apply.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-handoff-apply-'));
  try {
    const on = JSON.parse(hostHookOutputs(dir, ['claude-code'], true, false, false, false, false, () => ({}))['.claude/settings.json'].content);
    assert.match(on.hooks.SubagentStop[0].hooks[0].command, /hook subagent-stop/);
    const off = hostHookOutputs(dir, ['claude-code'], false, true, false, false, false, () => ({}))['.claude/settings.json'];
    assert.equal(JSON.parse(off.content).hooks?.SubagentStop, undefined, 'no entry when the tool hooks are off');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
