// `plan drive` (prototype): the run loop as a script. A fake worker stands in for the model sessions, so the test proves the loop:
// one session per group, the files committed, the Check run by finish-step, the review written, and a stop that names its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, chmodSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { handoffResult, reviewVerdict, importantFindings, verdictFirst, isHeavy, choicesOf, wideningArg } from '../src/runs/drive.mjs';
import { hostOp, headlessHosts } from '../src/hosts/registry.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const step = (id, title, cls, needs, check, scope, executor) => `### ${id} ${title} — [ ]\nClass: ${cls} · Effort: low · Needs: ${needs} · Check: \`${check}\`\nScope: ${scope}\nRun: Wave ${id} · Cluster: c${id} · Owns: ${scope} · Executor: ${executor}\nDo: make it.\nDone-when: the Check passes.\n`;
const PLAN = `# P — plan\n\n**Status legend**: x\n\n${step('1', 'Make a', 'implement', 'none', 'test -f src/a/made.txt', 'src/a/', 'implementer')}\n${step('2', 'Make b', 'implement', 'none', 'test -f src/b/made.txt', 'src/b/', 'implementer')}\n${step('3', 'Review', 'review', '1, 2', "grep -Eq '^(PASS|NOTES)' docs/reviews/p.md", 'docs/reviews/p.md', 'reviewer')}`;

// The fake: a reviewer (it is given read-only tools) replies FAKE_REVIEW; a worker writes made.txt under each Own path and replies
// DONE, or replies BLOCKED and writes nothing when FAKE_MODE is blocked. Every call is appended to calls.log beside it.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const a = process.argv.slice(2); const prompt = a[a.indexOf('-p') + 1];
const reviewer = a.includes('Read,Glob,Grep');
const sys = a.includes('--append-system-prompt') ? a[a.indexOf('--append-system-prompt') + 1] : '';
const log = (o) => fs.appendFileSync(path.join(__dirname, 'events.log'), JSON.stringify({ at: Date.now(), pid: process.pid, ...o }) + '\\n');
fs.appendFileSync(path.join(__dirname, 'calls.log'), (reviewer ? 'reviewer' : 'worker') + ' ' + JSON.stringify(a.filter((x) => x !== prompt && x !== sys)) + '\\n');
log({ event: 'start', cwd: process.cwd(), reviewer, short: process.env.FORCE_PROMPT_CACHING_5M === '1', ping: /single word ok/.test(prompt), own: (/^Own: (.+)$/m.exec(prompt) || [])[1], sys: sys.length, sysHasAgents: sys.includes('===== AGENTS.md ====='), promptHasSpec: prompt.includes('===== docs/spec-a.md =====') });
console.log(JSON.stringify({ type: 'assistant', message: { usage: { cache_read_input_tokens: 123 } } }));
log({ event: 'first' });
if (process.env.FAKE_PING_SLOW && /single word ok/.test(prompt)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_PING_SLOW));
if (process.env.FAKE_SLOW) { const until = Date.now() + Number(process.env.FAKE_SLOW); while (Date.now() < until); }
let result;
const blockedPath = process.env.FAKE_BLOCK && prompt.includes('Own: ' + process.env.FAKE_BLOCK);
if (blockedPath && process.env.FAKE_LEAVE) { fs.mkdirSync(process.env.FAKE_BLOCK, { recursive: true }); fs.writeFileSync(path.join(process.env.FAKE_BLOCK, 'half.txt'), 'half'); }
const isFix = prompt.startsWith('Goal: fix the findings');
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
if (reviewer && process.env.FAKE_EMPTY_REVIEW) result = '';
else if (reviewer && process.env.FAKE_REVIEW_ONCE && fs.existsSync(path.join(__dirname, 'reviewed'))) result = 'PASS\\nnone';
else if (reviewer) { write(path.join(__dirname, 'reviewed'), 'x'); result = process.env.FAKE_REVIEW || 'PASS\\nnone'; }
else if (isFix && process.env.FAKE_FIX_BREAKS) { fs.rmSync('src/a/made.txt'); result = 'result: DONE\\nproven: none\\nnext: none'; }
else if (process.env.FAKE_MODE === 'blocked' || blockedPath) result = 'result: BLOCKED, a file outside Own is needed\\nproven: none\\nnext: ask the owner';
else if (/single word ok/.test(prompt)) result = 'ok';
else {
  for (const m of prompt.matchAll(/^Own: (.+)$/gm)) for (const p of m[1].split(',').map((s) => s.trim())) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'made.txt'), 'x\\n'); }
  result = (process.env.FAKE_RESULT ?? 'result: DONE') + '\\nproven: true=0\\nnext: none';
  // Extra things a worker does: FAKE_DO maps an Own path to JavaScript run in the worker's directory.
  const extra = JSON.parse(process.env.FAKE_DO || '{}');
  for (const [own, code] of Object.entries(extra)) if (prompt.includes('Own: ' + own)) new Function('fs', 'write', code)(fs, write);
  if (process.env.FAKE_CHOICE && prompt.includes('a choice that can be undone'.slice(2))) result += '\\nchoice: which name for the file? | recommended: made.txt';
}
console.log(JSON.stringify({ type: 'result', result, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } }));
`;

function setup(extraEnv = {}, { plan = PLAN, files = {}, fake: script = FAKE, origin = false } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-drive-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), plan);
  for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), text); }
  const fake = path.join(base, 'fake-claude');
  writeFileSync(fake, script);
  chmodSync(fake, 0o755);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'owner@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'docs: a plan');
  // The tests may themselves run in an agent session; a drive in one needs an approved plan, so the markers are cleared.
  const outer = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CLAUDECODE', 'OPENCODE', 'CURSOR_AGENT', 'GEMINI_CLI', 'CODEX_SANDBOX', 'OPENCODE_CONFIG_CONTENT'].includes(k)));
  const env = { ...outer, GO_GETTER_HOME: path.join(base, 'home'), GO_GETTER_DRIVE_BIN: fake, ...extraEnv };
  const gh = path.join(base, 'gh-state.json');
  if (origin) {
    // A bare remote with a default branch, and the fake `gh` of the ship tests with green CI, first on PATH.
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(base, 'remote.git')]);
    git('remote', 'add', 'origin', path.join(base, 'remote.git'));
    git('push', '-q', '-u', 'origin', 'main');
    git('remote', 'set-head', 'origin', '-a');
    mkdirSync(path.join(base, 'bin'));
    symlinkSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'support/fake-gh.mjs'), path.join(base, 'bin', 'gh'));
    writeFileSync(gh, JSON.stringify({ checks: [{ name: 't', bucket: 'pass' }] }));
    Object.assign(env, { PATH: `${path.join(base, 'bin')}:${process.env.PATH}`, GH_FAKE_STATE: gh, GO_GETTER_SHIP_NO_CI_GRACE_MS: '0' });
  }
  return {
    dir, git, base,
    gh: () => JSON.parse(readFileSync(gh, 'utf8')),
    read: (p) => readFileSync(path.join(dir, p), 'utf8'),
    events: () => (existsSync(path.join(base, 'events.log')) ? readFileSync(path.join(base, 'events.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    calls: () => (existsSync(path.join(base, 'calls.log')) ? readFileSync(path.join(base, 'calls.log'), 'utf8').trim().split('\n') : []),
    start: () => spawn(process.execPath, [cli, 'plan', 'drive', 'docs/plans/p.md', '--host', 'claude-code'], { cwd: dir, env, stdio: 'ignore' }),
    drive: (...args) => spawnSync(process.execPath, [cli, 'plan', 'drive', 'docs/plans/p.md', ...(args.includes('--host') ? [] : ['--host', 'claude-code']), ...args], { cwd: dir, env, encoding: 'utf8' }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('a drive runs each group in one session, commits, checks, reviews, and ends the run', () => {
  const s = setup();
  try {
    const r = s.drive('--host-arg', '--model', '--host-arg', 'sonnet');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /drive: finished; steps done: (1, 2|2, 1), 3; 3 model sessions, 30 tokens, \$0\.03/, 'no second worker: two steps finishing at once do not meet in git');
    assert.equal(s.git('branch', '--show-current'), 'run/p', 'the default branch is left before any work');
    const plan = s.read('docs/plans/p.md');
    for (const id of ['1', '2', '3']) assert.match(plan, new RegExp(`^### ${id} .*\\[x\\]`, 'm'), `step ${id} is marked done`);
    assert.equal(s.read('src/a/made.txt'), 'x\n');
    assert.match(s.read('docs/reviews/p.md'), /^PASS/);
    assert.equal(s.git('status', '--porcelain'), '', 'everything is committed');
    const calls = s.calls();
    assert.deepEqual(calls.map((c) => c.split(' ')[0]).sort(), ['reviewer', 'worker', 'worker']);
    assert.ok(calls.every((c) => c.includes('"--model","sonnet"')), '--host-arg reaches every session');
    assert.ok(calls.filter((c) => c.startsWith('worker')).every((c) => c.includes('"--tools","Read,Write,Edit,Glob,Grep,Bash"')), 'a worker gets the tools of its work only');
    assert.ok(calls.at(-1).includes('"--tools","Read,Glob,Grep"'), 'a reviewer gets read tools only');
    assert.ok(calls.at(-1).startsWith('reviewer'), 'the reviewer runs after the steps it reads');
  } finally {
    s.cleanup();
  }
});

test('a worker that is BLOCKED twice is parked with its step named and nothing marked', () => {
  const s = setup({ FAKE_MODE: 'blocked' });
  try {
    const r = s.drive('--max-concurrent', '1');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /^- step 1 \(parked by the drive\): step 1: result: BLOCKED/m);
    assert.equal(s.calls().length, 4, 'one worker and one second worker per step, then no more');
    assert.doesNotMatch(s.read('docs/plans/p.md'), /\[x\]/);
  } finally {
    s.cleanup();
  }
});

test('an important finding gets one fix and a second review; a second one stops the drive', () => {
  const s = setup({ FAKE_REVIEW: 'NOTES\nsrc/a/made.txt:1, important, wrong content' });
  try {
    const r = s.drive();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /review step 3: (a second review still has an important finding|the fix changed nothing)/);
    assert.doesNotMatch(s.read('docs/plans/p.md'), /^### 3 .*\[x\]/m);
  } finally {
    s.cleanup();
  }
});

test('the replies are read by their first word and their fields', () => {
  assert.equal(handoffResult('result: done, all green\nproven: x=0'), 'DONE');
  assert.equal(handoffResult('I did it'), null);
  assert.equal(reviewVerdict('**BLOCK**\nfile:1, important, x'), 'BLOCK');
  assert.equal(reviewVerdict('looks fine'), 'NOTES', 'a missing verdict word counts as NOTES');
  assert.equal(reviewVerdict('  \n'), null, 'an empty reply is no verdict');
  assert.equal(reviewVerdict('**Verdict:** BLOCK\nx'), 'BLOCK');
  assert.equal(verdictFirst('## Verdict: PASS\nnone'), 'PASS\nnone');
  assert.equal(reviewVerdict('I have read it all.\n\nNOTES\na:1, nit, x'), 'NOTES', 'a sentence before the verdict is passed over');
  assert.equal(verdictFirst('I have read it all.\n\n**PASS**\nnone'), 'PASS\nnone', 'the verdict file starts at the verdict word, which a Check reads');
  assert.equal(verdictFirst('fine'), 'NOTES\nfine');
  assert.equal(isHeavy('Goal: x\nLimits: none'), false);
  assert.equal(isHeavy('Goal: x'), false);
  assert.equal(isHeavy('Goal: x\nLimits: 8 GB free memory, one build at once'), true, 'a heavy step keeps the long cache: it may sit in one command past 5 minutes');
  assert.deepEqual(importantFindings('PASS\na:1, nit, x\nb:2, important, y'), ['b:2, important, y']);
  const line = JSON.stringify({ type: 'result', result: 'ok', total_cost_usd: 1.5, modelUsage: { a: { inputTokens: 1, outputTokens: 1 }, b: { cacheReadInputTokens: 5, cacheCreationInputTokens: 3 } } });
  assert.deepEqual(hostOp('claude-code', 'sessionEvent', { line }), { result: { text: 'ok', tokens: 10, usd: 1.5 } });
  assert.deepEqual(hostOp('claude-code', 'sessionEvent', { line: JSON.stringify({ type: 'assistant', message: { usage: { cache_read_input_tokens: 7 } } }) }), { first: { cacheRead: 7 } });
  assert.deepEqual(hostOp('claude-code', 'sessionEvent', { line: 'not json' }), {});
});

// Six steps: 2 is blocked by its worker, 3 needs 2; 4 is the owner's, 5 needs 4; 1 and 6 need nothing.
const hitlStep = (id, needs, dir, owner = 'agent') => `### ${id} Make ${dir} — [ ]\nClass: implement · Effort: low · Needs: ${needs} · Check: \`test -f src/${dir}/made.txt\`\nOwner: ${owner}\nScope: src/${dir}/\nRun: Wave ${id} · Cluster: c${id} · Owns: src/${dir}/ · Executor: implementer\nDo: make it, as docs/spec-a.md says.\nDone-when: the Check passes.\n`;
const HITL = `# P — plan\n\n**Status legend**: x\n\n${[hitlStep('1', 'none', 'a'), hitlStep('2', 'none', 'b'), hitlStep('3', '2', 'c'), hitlStep('4', 'none', 'd', 'human'), hitlStep('5', '4', 'e'), hitlStep('6', 'none', 'f')].join('\n')}`;

test('what needs a person is parked and asked once, while every step that does not need it runs', () => {
  const s = setup({ FAKE_BLOCK: 'src/b/' }, { plan: HITL, files: { 'docs/spec-a.md': 'the spec\n' } });
  try {
    const r = s.drive();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /known before any work: step 4 needs a person/, 'a step the plan holds for a person is said before the work starts');
    assert.match(r.stdout, /^needs you: 2 items, in one stop$/m);
    assert.match(r.stdout, /^- step 4 \(held by the plan\): [^\n]*; keeps step 5 from running$/m);
    assert.match(r.stdout, /^- step 2 \(parked by the drive\): [^\n]*BLOCKED[^\n]*; keeps step 3 from running$/m);
    assert.match(r.stdout, /^continue with: go-getter plan drive docs\/plans\/p\.md$/m);
    assert.match(r.stdout, /^meter: interruptions 1, items 2, steps done 2, steps waiting 4$/m);
    const plan = s.read('docs/plans/p.md');
    for (const id of ['1', '6']) assert.match(plan, new RegExp(`^### ${id} .*\\[x\\]`, 'm'), `step ${id} ran although others wait`);
    for (const id of ['2', '3', '4', '5']) assert.doesNotMatch(plan, new RegExp(`^### ${id} .*\\[x\\]`, 'm'), `step ${id} waits`);
    assert.match(plan, /blocking [^\n]*step 2 did not finish/, 'the parked step is in the owner queue of the State section');
    const owned = s.events().filter((e) => e.event === 'start').map((e) => e.own).sort();
    assert.deepEqual(owned, ['src/a/', 'src/b/', 'src/b/', 'src/f/'], 'no session for a step behind a waiting one');
  } finally {
    s.cleanup();
  }
});

test('workers get the shared files in the system prompt and their own in the prompt; with a layer worth it, one starts first', () => {
  const s = setup({ FAKE_SLOW: '300', GO_GETTER_DRIVE_PING_MS: '120' }, { plan: HITL.replace('Owner: human', 'Owner: agent'), files: { 'docs/spec-a.md': `${'the spec. '.repeat(900)}\n`, 'AGENTS.md': 'Project rules.\n' } });
  try {
    const r = s.drive('--max-concurrent', '4');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const starts = s.events().filter((e) => e.event === 'start' && !e.ping);
    const wave1 = starts.slice(0, 4);
    assert.ok(starts.every((e) => e.short), 'a worker of a step that is not heavy writes the 5-minute cache');
    const pings = s.events().filter((e) => e.event === 'start' && e.ping);
    assert.ok(pings.length >= 1 && pings.every((e) => e.sys === wave1[0].sys), 'a wave longer than the ping interval gets a session that reads the same shared layer');
    assert.match(r.stdout, /^keep-warm pings: \d+, /m);
    assert.match(r.stdout, /; 6 model sessions, /, 'a ping is not counted as a session of work');
    assert.ok(wave1.every((e) => e.sysHasAgents && e.sys > 8000), 'the instruction file and the file every step names are the shared layer');
    assert.equal(new Set(wave1.map((e) => e.sys)).size, 1, 'the same bytes for every worker of the wave');
    assert.ok(wave1.every((e) => !e.promptHasSpec), 'a shared file is not repeated in the prompt');
    const firstReply = s.events().find((e) => e.event === 'first' && e.pid === wave1[0].pid).at;
    assert.ok(wave1.slice(1).every((e) => e.at >= firstReply), 'the siblings start at the first worker\'s first reply, not before');
    assert.match(r.stdout, /first request read 123 tokens from cache after [\d.]+ s/);
    assert.match(r.stdout, /^meter: interruptions 0, items 0, steps done 6, steps waiting 0$/m);
  } finally {
    s.cleanup();
  }
});

test('a keep-warm session still in flight when its wave ends is waited for and counted', () => {
  const s = setup({ FAKE_SLOW: '400', FAKE_PING_SLOW: '1500', GO_GETTER_DRIVE_PING_MS: '150' }, { plan: HITL.replace('Owner: human', 'Owner: agent'), files: { 'docs/spec-a.md': `${'the spec. '.repeat(900)}\n` } });
  try {
    const r = s.drive('--max-concurrent', '4');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const started = s.events().filter((e) => e.event === 'start' && e.ping).length;
    assert.ok(started >= 1);
    assert.equal(Number(/^keep-warm pings: (\d+), /m.exec(r.stdout)?.[1]), started, 'every ping that was started is in the report');
  } finally {
    s.cleanup();
  }
});

test('a step likely to raise a question is run before the others of its wave', () => {
  const s = setup({}, { plan: PLAN.replace('Do: make it.\nDone-when: the Check passes.\n\n### 3', 'Do: make it.\n\n### 3') });
  try {
    const r = s.drive('--max-concurrent', '1');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.deepEqual(s.events().filter((e) => e.event === 'start' && !e.reviewer).map((e) => e.own), ['src/b/', 'src/a/'], 'step 2 has no Done-when, so it goes first');
  } finally {
    s.cleanup();
  }
});

test('a reversible choice proceeds on its recommendation and is listed afterwards', () => {
  const s = setup({ FAKE_CHOICE: '1' });
  try {
    const r = s.drive();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /drive: finished; steps done: [123, ]+;/, 'nothing waits for the choice');
    assert.match(r.stdout, /^decided on a recommendation, reverse any you disagree with:$/m);
    assert.match(r.stdout, /^- step [12]: which name for the file\? -> made\.txt$/m);
  } finally {
    s.cleanup();
  }
});

test('the branch is pushed and its pull request opened when the delivery unit is complete, and never merged', () => {
  const s = setup({}, { origin: true });
  try {
    const r = s.drive();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /pr: held: delivery is per-phase/, 'the first wave does not complete the unit');
    assert.match(r.stdout, /^pr: opened https:/m);
    const calls = s.gh().calls.map((c) => c.slice(0, 2).join(' '));
    assert.equal(calls.filter((c) => c === 'pr create').length, 1);
    assert.ok(!calls.includes('pr merge'));
    assert.equal(s.git('ls-remote', 'origin', 'refs/heads/run/p').split('\t')[0], s.git('rev-parse', 'HEAD'), 'every commit is on the remote');
  } finally {
    s.cleanup();
  }
});

// The pool of the project, as its tests force it: slots beside the checkout, in <dir>-wt.
const POOL = { GO_GETTER_TEST_MODE: '1', GO_GETTER_POOL_CONFIG: '{"size":3,"warm":0}' };
const leases = (s) => readdirSync(path.join(s.dir, '.go-getter/pool/leases')).filter((f) => f.endsWith('.json'));

test('where the project uses slots, each worker has a worktree of its own, freed once its work is picked up', () => {
  const s = setup(POOL);
  try {
    const r = s.drive();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const workers = s.events().filter((e) => e.event === 'start' && !e.reviewer);
    assert.equal(new Set(workers.map((e) => e.cwd)).size, 2);
    assert.ok(workers.every((e) => path.dirname(e.cwd) === `${s.dir}-wt`), 'no worker works in the drive\'s checkout');
    assert.ok(s.calls().filter((c) => c.startsWith('worker')).every((c) => c.includes('--exclude-dynamic-system-prompt-sections')), 'else two directories share no cached prefix');
    for (const d of ['a', 'b']) assert.equal(s.read(`src/${d}/made.txt`), 'x\n');
    assert.equal(s.git('status', '--porcelain'), '');
    assert.deepEqual(leases(s), [], 'every slot is released');
  } finally {
    s.cleanup();
  }
});

test('a slot holding the files of a parked step is kept and named', () => {
  const s = setup({ ...POOL, FAKE_BLOCK: 'src/b/', FAKE_LEAVE: '1' });
  try {
    const r = s.drive();
    assert.equal(r.status, 1, r.stdout);
    const kept = /\(its files are in ([^)]+)\)/.exec(r.stdout)?.[1];
    assert.ok(kept, r.stdout);
    assert.equal(readFileSync(path.join(kept, 'src/b/half.txt'), 'utf8'), 'half');
    assert.ok(!existsSync(path.join(s.dir, 'src/b/half.txt')), 'the drive\'s checkout stays clean of it');
    assert.equal(leases(s).length, 1);
  } finally {
    s.cleanup();
  }
});

test('how a session is started is the host\'s: a host without headless sessions is refused by name, before any work', () => {
  assert.deepEqual(headlessHosts(), ['claude-code', 'opencode']);
  assert.deepEqual(hostOp('kilo', 'headlessSession', { role: 'implementer', prompt: 'x' }), { missing: 'headlessSession' });
  const reviewer = hostOp('claude-code', 'headlessSession', { role: 'reviewer', roleDefined: true, prompt: 'p', readOnly: true, shortCache: true, extraArgs: ['--allowedTools', 'Bash(*)', '--model', 'x'] });
  assert.equal(reviewer.command, 'claude');
  assert.ok(!reviewer.args.includes('Bash(*)') && reviewer.args.includes('x'), 'a read-only session takes no tool allowance from the caller');
  assert.deepEqual(reviewer.env, { FORCE_PROMPT_CACHING_5M: '1' });
  assert.deepEqual(hostOp('claude-code', 'headlessSession', { role: 'implementer', prompt: 'p' }).env, {}, 'a long-lived session keeps the host default');
  const s = setup();
  try {
    const r = s.drive('--host', 'kilo');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /host kilo has no headless session that a script can start; hosts that have one: claude-code, opencode/);
    assert.equal(s.calls().length, 0);
    assert.equal(s.git('branch', '--show-current'), 'main', 'nothing was touched');
  } finally {
    s.cleanup();
  }
});

test('opencode: the prompt goes on stdin, the shared layer leads it, and a read-only session is denied writing', () => {
  assert.deepEqual(hostOp('opencode', 'agentFile', { role: 'reviewer' }), { file: '.opencode/agents/reviewer.md' });
  const worker = hostOp('opencode', 'headlessSession', { role: 'implementer', roleDefined: true, prompt: 'the work', shared: 'the layer', shortCache: true, extraArgs: ['--model', 'p/m'] });
  assert.equal(worker.command, 'opencode');
  assert.deepEqual(worker.args, ['run', '--standalone', '--format', 'json', '--title', 'go-getter drive: implementer', '--agent', 'implementer', '--model', 'p/m']);
  assert.equal(worker.stdin, 'the layer\n\n=====\n\nthe work');
  assert.equal(worker.sharedCached, false, 'no system-prompt flag, so a sibling cannot read the layer from the cache');
  assert.deepEqual(JSON.parse(worker.env.OPENCODE_CONFIG_CONTENT).permissions, [{ action: 'subagent', resource: '*', effect: 'deny' }], 'a worker may not delegate: a subagent\'s tokens are not counted');
  const reviewer = hostOp('opencode', 'headlessSession', { role: 'reviewer', prompt: 'p', readOnly: true, extraArgs: ['--auto', '--model', 'p/m'] });
  assert.ok(!reviewer.args.includes('--auto') && !reviewer.args.includes('--agent') && reviewer.args.includes('p/m'));
  const readOnly = [['*', 'deny'], ['read', 'allow'], ['grep', 'allow'], ['glob', 'allow']].map(([action, effect]) => ({ action, resource: '*', effect }));
  const config = JSON.parse(reviewer.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(config.permissions, readOnly);
  assert.deepEqual(config.agents.reviewer.permissions, readOnly, 'a rule of the user\'s for the agent cannot override');
  const merged = JSON.parse(hostOp('opencode', 'headlessSession', { role: 'reviewer', prompt: 'p', readOnly: true, env: { OPENCODE_CONFIG_CONTENT: '{"model":"p/own","permissions":[{"action":"edit","resource":"*","effect":"allow"}]}' } }).env.OPENCODE_CONFIG_CONTENT);
  assert.equal(merged.model, 'p/own', 'the caller\'s inline config is kept');
  assert.deepEqual(merged.permissions.slice(1), readOnly, 'the drive\'s rules come after the caller\'s');
  assert.equal(hostOp('claude-code', 'headlessSession', { role: 'implementer', prompt: 'p' }).sharedCached, true);
});

test('opencode: an event line gives its text, its tokens and cost, or its error', () => {
  const read = (o) => hostOp('opencode', 'sessionEvent', { line: JSON.stringify(o) });
  assert.deepEqual(read({ type: 'step_finish', part: { cost: 0.5, tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } } }), { first: { cacheRead: 4 }, usage: { tokens: 15, usd: 0.5 } });
  assert.deepEqual(read({ type: 'text', part: { messageID: 'm1', text: 'hi' } }), { text: 'hi', message: 'm1' });
  assert.deepEqual(read({ type: 'error', error: { message: 'no provider' } }), { error: 'no provider' });
  assert.deepEqual(read({ type: 'step_start', part: {} }), {});
  assert.deepEqual(hostOp('opencode', 'sessionEvent', { line: 'not json' }), {});
});

// The fake OpenCode: the prompt comes on stdin, the reply is several events and there is no closing result line.
const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const prompt = fs.readFileSync(0, 'utf8');
const say = (o) => console.log(JSON.stringify(o));
const finish = () => say({ type: 'step_finish', part: { cost: 0.01, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } } } });
fs.appendFileSync(path.join(__dirname, 'calls.log'), (process.env.PWD === process.cwd() ? 'here ' : 'elsewhere ') + JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.FAKE_ERROR) { say({ type: 'error', error: { message: 'no provider' } }); process.exit(1); }
say({ type: 'text', part: { messageID: 'm1', text: 'BLOCK is what I will not say' } });
finish();
let reply = 'PASS\\nnone';
if (!process.env.OPENCODE_CONFIG_CONTENT.includes('"glob"')) {
  for (const m of prompt.matchAll(/^Own: (.+)$/gm)) for (const p of m[1].split(',').map((s) => s.trim())) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'made.txt'), 'x\\n'); }
  reply = 'result: DONE\\nproven: true=0\\nnext: none';
}
say({ type: 'text', part: { messageID: 'm2', text: reply } });
finish();
`;

test('a drive on opencode reads its replies from the event stream and ends the run', () => {
  const s = setup({}, { fake: FAKE_OPENCODE });
  try {
    const r = s.drive('--host', 'opencode');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /3 model sessions, 60 tokens, \$0\.06/, 'every step of every session is added up');
    assert.match(s.read('docs/reviews/p.md'), /^PASS/, 'the reply is the last message, not the words before it');
    assert.ok(s.calls().every((c) => c.startsWith('here ')), 'opencode takes its directory from PWD');
  } finally {
    s.cleanup();
  }
});

test('a session that reports an error names it', () => {
  const s = setup({ FAKE_ERROR: '1' }, { fake: FAKE_OPENCODE });
  try {
    const r = s.drive('--host', 'opencode', '--max-concurrent', '1');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /the worker session did not finish: no provider/);
  } finally {
    s.cleanup();
  }
});

const lines = (s, p) => s.git('log', '--format=%s', p ?? 'HEAD').split('\n');
const done = (s, id) => new RegExp(`^### ${id} .*\\[x\\]`, 'm').test(s.read('docs/plans/p.md'));
function run(env, options, check) {
  const s = setup(env, options);
  try { check(s.drive(...(options?.args ?? [])), s); } finally { s.cleanup(); }
}
const ONE = PLAN.slice(0, PLAN.indexOf('### 2'));

test('a worker reply that is PARTIAL or has no result line marks nothing, whatever the Check says', () => {
  for (const FAKE_RESULT of ['result: PARTIAL', 'all done']) {
    run({ FAKE_RESULT }, { plan: ONE }, (r, s) => {
      assert.equal(r.status, 1, r.stdout);
      assert.ok(!done(s, 1));
      assert.equal(s.calls().length, 2, 'one more worker, then parked');
    });
  }
});

test('an empty review reply and a "Verdict: BLOCK" do not mark the review step', () => {
  for (const env of [{ FAKE_EMPTY_REVIEW: '1' }, { FAKE_REVIEW: 'Verdict: BLOCK' }]) {
    run(env, {}, (r, s) => {
      assert.equal(r.status, 1, r.stdout);
      assert.ok(!done(s, 3));
      assert.match(r.stdout, /step 3 \(parked by the drive\)/);
    });
  }
});

test('a rerun reviews the steps an earlier drive finished', () => {
  const s = setup({}, { plan: PLAN.slice(0, PLAN.indexOf('### 3')) });
  try {
    assert.equal(s.drive().status, 0);
    writeFileSync(path.join(s.dir, 'docs/plans/p.md'), `${s.read('docs/plans/p.md')}\n${PLAN.slice(PLAN.indexOf('### 3'))}`);
    s.git('commit', '-qam', 'docs: a review step');
    const r = s.drive();
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(done(s, 3));
  } finally {
    s.cleanup();
  }
});

test('a review fix that turns a reviewed step\'s Check red is taken back and the review step stays open', () => {
  run({ FAKE_REVIEW: 'NOTES\nsrc/a/made.txt:1, important, wrong', FAKE_REVIEW_ONCE: '1', FAKE_FIX_BREAKS: '1' }, {}, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /the Check of step 1 is red after the review fix, which is not committed/);
    assert.equal(s.read('src/a/made.txt'), 'x\n');
    assert.ok(!done(s, 3));
  });
});

test('in a shared checkout, another worker\'s unfinished edit does not refuse a step, and a parked one is put aside', () => {
  run({ FAKE_BLOCK: 'src/b/', FAKE_DO: '{}' }, { files: { 'src/b/half.txt': 'before\n' }, fake: FAKE.replace("fs.writeFileSync(path.join(process.env.FAKE_BLOCK, 'half.txt'), 'half')", "0") .replace("let result;", "let result;\nif (prompt.includes('Own: src/b/')) fs.writeFileSync('src/b/half.txt', 'half');\nelse if (!reviewer) { const until = Date.now() + 700; while (Date.now() < until); }") }, (r, s) => {
    assert.ok(done(s, 1), `${r.stdout}\n${r.stderr}`);
    assert.equal(s.calls().filter((c) => c.startsWith('worker')).length, 3, 'step 1 needed no second worker');
    assert.match(r.stdout, /its files are in git stash: drive p: step 2, not passed/);
    assert.equal(s.git('status', '--porcelain', '--', 'src'), '');
    assert.match(s.git('stash', 'list'), /step 2, not passed/);
  });
});

test('after the run is ended or its spend cap reached, nothing more is started', () => {
  const stopsIt = `require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(cli)}, 'plan', 'stop']);`;
  run({}, { plan: PLAN.replace('Needs: none · Check: `test -f src/b', 'Needs: 1 · Check: `test -f src/b'), fake: FAKE.replace("let result;", `let result;\n${stopsIt}`) }, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /the run has ended/);
    assert.equal(s.calls().length, 1);
  });
});

test('a session past its time limit is ended', () => {
  run({ GO_GETTER_DRIVE_SESSION_MS: '500', FAKE_SLOW: '20000' }, { plan: ONE }, (r) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /ran past its limit/);
  });
});

test('from an agent session the drive wants an approved plan and no widening host argument', () => {
  run({ CLAUDECODE: '1' }, {}, (r, s) => {
    assert.match(r.stdout, /an agent session drives an approved plan only/);
    assert.equal(s.calls().length, 0);
  });
  run({ CLAUDECODE: '1' }, { args: ['--host-arg', '--dangerously-skip-permissions'] }, (r, s) => {
    assert.match(r.stdout, /--host-arg --dangerously-skip-permissions is not passed on from an agent session/);
    assert.equal(s.calls().length, 0);
  });
  assert.equal(wideningArg(['--model', 'sonnet', '--max-turns=3']), null);
  assert.equal(wideningArg(['--model=x', '--auto']), '--auto');
});

test('a worker that edits its step\'s Check is not finished by the edited text', () => {
  const edit = "const f = 'docs/plans/p.md'; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('test -f src/a/made.txt', 'true'));";
  run({ FAKE_DO: JSON.stringify({ 'src/a/': edit }) }, { plan: ONE }, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /step 1 of docs\/plans\/p\.md changed during the drive/);
    assert.ok(!done(s, 1));
    assert.ok(!lines(s).some((l) => /step 1/.test(l)), 'no commit of the step stays');
  });
});

test('in a slot, a glob, a deletion and a rename under Own are all committed', () => {
  const plan = ONE.replace('test -f src/a/made.txt', 'test ! -f src/a/old.txt && test ! -f src/a/from.txt && test -f src/a/to.txt').replace('Scope: src/a/', 'Scope: src/a/*.txt').replace('Owns: src/a/', 'Owns: src/a/*.txt');
  const work = "fs.rmSync('src/a/*.txt', { recursive: true }); fs.rmSync('src/a/old.txt', { force: true }); if (fs.existsSync('src/a/from.txt')) fs.renameSync('src/a/from.txt', 'src/a/to.txt');";
  run({ ...POOL, FAKE_DO: JSON.stringify({ 'src/a/': work }) }, { plan, files: { 'src/a/old.txt': 'old\n', 'src/a/from.txt': 'from\n' } }, (r, s) => {
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.deepEqual(s.git('ls-files', 'src').split('\n'), ['src/a/to.txt']);
  });
});

test('in a slot, a file outside Own keeps the step open', () => {
  run({ ...POOL, FAKE_DO: JSON.stringify({ 'src/a/': "write('other/x.txt', 'x');" }) }, { plan: ONE }, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /outside Own/);
    assert.ok(!done(s, 1));
  });
});

test('a red Check leaves no commit of the step on the branch', () => {
  for (const env of [{}, POOL]) {
    run(env, { plan: ONE.replace('test -f src/a/made.txt', 'false') }, (r, s) => {
      assert.equal(r.status, 1, r.stdout);
      assert.ok(!lines(s).some((l) => l.startsWith('feat(p)')), lines(s).join('\n'));
    });
  }
});

test('red CI after the pull request is opened is reported as open, and a rerun tries delivery again', () => {
  const s = setup({}, { origin: true });
  try {
    writeFileSync(path.join(s.base, 'gh-state.json'), JSON.stringify({ checks: [{ name: 't', bucket: 'fail' }] }));
    const first = s.drive();
    assert.equal(first.status, 1, first.stdout);
    assert.match(first.stdout, /^pr open, but not green: https:/m);
    assert.match(first.stdout, /the pull request is open but not green/);
    const again = s.drive();
    assert.equal(again.status, 1, `a rerun does not call it finished\n${again.stdout}\n${again.stderr}`);
    assert.match(again.stdout, /pr open, but not green/);
  } finally {
    s.cleanup();
  }
});

test('a choice line in backticks or bold is read, and a session binary that cannot start says why', () => {
  assert.deepEqual(choicesOf('`choice: a? | recommended: b`\n- **choice:** c? | recommended: d'), [{ question: 'a?', recommendation: 'b' }, { question: 'c?', recommendation: 'd' }]);
  run({ GO_GETTER_DRIVE_BIN: '/nonexistent/claude' }, { plan: ONE }, (r) => {
    assert.match(r.stdout, /did not finish: spawn \/nonexistent\/claude ENOENT/);
  });
});

test('the read-only claude-code session loads no MCP server and takes the routed model', () => {
  const call = (more) => hostOp('claude-code', 'headlessSession', { role: 'reviewer', prompt: 'p', readOnly: true, ...more }).args.join(' ');
  assert.match(call({}), /--strict-mcp-config --disallowedTools mcp__\*/);
  assert.match(call({}), /--max-turns 200/);
  assert.match(call({ route: { delegateModel: 'sonnet' } }), /--model sonnet/);
  assert.doesNotMatch(call({ route: { delegateModel: 'sonnet' }, extraArgs: ['--model', 'opus'] }), /--model sonnet/);
  assert.doesNotMatch(call({ route: { delegateModel: 'sonnet' }, forceModel: true, extraArgs: ['--model', 'opus'] }), /opus/);
});

test('a Data step runs on the routed model, whatever --model or the agent definition says', async () => {
  const { loadPack } = await import('../src/packs.mjs');
  const { planRender, applyRender } = await import('../src/render.mjs');
  const { pack: governance, adoptGovernance } = await import('./support/governance-packs.mjs');
  const root = path.resolve(path.dirname(cli), '..', '..');
  const recommended = (p) => Object.fromEntries(p.questions.map((q) => [q.id, q.options ? q.options.find((o) => o.recommended).id : q.default]).filter(([, v]) => v !== undefined));
  const s = setup({}, { plan: ONE.replace('Effort: low ·', 'Effort: low · Data: internal ·'), files: { '.claude/agents/implementer.md': 'x\n' } });
  try {
    mkdirSync(path.join(s.dir, 'docs/skills'), { recursive: true });
    mkdirSync(path.join(s.dir, 'docs/facts'), { recursive: true });
    writeFileSync(path.join(s.dir, 'docs/skills/tags.md'), '# Tags\n\npractice-packs — x\nmodel-routing — x\ncost — x\nguardrail — x\ngovernance — x\nsecurity — x\nenforcement — x\nobservability — x\nagent-roles — x\nharness — x\n');
    for (const f of ['0011-model-pricing-anthropic', '0012-model-pricing-openai', '0013-model-pricing-google', '0024-model-tiers-and-host-providers']) writeFileSync(path.join(s.dir, 'docs/facts', `${f}.md`), readFileSync(path.join(root, 'docs/facts', `${f}.md`)));
    const adopt = (id, answers) => { const p = loadPack(path.join(root, `src/packs/${id}/pack.json`)); applyRender({ root: s.dir, plan: planRender({ root: s.dir, pack: p, answers: answers ?? recommended(p), acceptedBy: 't', date: '2026-10-05' }) }); };
    adopt('orchestration');
    adopt('telemetry', { recording: 'metadata-log', retention: '30', export: 'none' });
    adoptGovernance(s.dir, { ...recommended(governance), 'restricted-paths': ['secrets/'] });
    adopt('cost-routing');
    s.git('add', '-A');
    s.git('commit', '-qm', 'docs: routing');
    const r = s.drive('--host-arg', '--model', '--host-arg', 'my-own-model');
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const call = s.calls()[0];
    assert.match(call, /"--model","(haiku|sonnet|opus)"/);
    assert.doesNotMatch(call, /my-own-model|"--agent"/);
  } finally {
    s.cleanup();
  }
});

test('the hook gates plan drive for an agent as it gates plan run', async () => {
  const { evaluatePreTool } = await import('../src/hook.mjs');
  const s = setup({}, { plan: ONE });
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(s.base, 'home');
  // The hook resolves a bare `go-getter` through PATH, which a CI runner lacks.
  const savedPath = process.env.PATH;
  mkdirSync(path.join(s.base, 'on-path'));
  symlinkSync(cli, path.join(s.base, 'on-path', 'go-getter'));
  process.env.PATH = `${path.join(s.base, 'on-path')}:${savedPath}`;
  try {
    const ask = (command) => evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command } }, 'claude-code');
    assert.ok(ask('go-getter plan drive docs/plans/p.md').deny, 'a plan no person approved');
    const approved = spawnSync(process.execPath, [cli, 'plan', 'approve', 'docs/plans/p.md'], { cwd: s.dir, env: { ...process.env, CLAUDECODE: '' }, encoding: 'utf8' });
    assert.equal(approved.status, 0, approved.stderr);
    assert.ok(!ask('go-getter plan drive docs/plans/p.md --host claude-code --max-concurrent 2').deny);
    for (const command of [
      'go-getter plan drive docs/plans/p.md --host-arg --dangerously-skip-permissions',
      'go-getter watch -- go-getter plan drive docs/plans/p.md',
      'GO_GETTER_DRIVE_BIN=/tmp/x go-getter plan drive docs/plans/p.md',
      'CLAUDECODE= go-getter plan drive docs/plans/p.md',
      'sh -c "go-getter plan drive docs/plans/p.md"',
      'go-getter plan drive',
    ]) assert.ok(ask(command).deny, command);
  } finally {
    saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved);
    process.env.PATH = savedPath;
    s.cleanup();
  }
});

test('what the user had uncommitted or staged is in no commit of the drive and is not reset', () => {
  // An untracked file of the user's under a reviewed step's Own, through a review fix whose Check is red.
  const s = setup({ FAKE_REVIEW: 'NOTES\nsrc/a/made.txt:1, important, wrong', FAKE_REVIEW_ONCE: '1', FAKE_FIX_BREAKS: '1' });
  try {
    mkdirSync(path.join(s.dir, 'src/a'), { recursive: true });
    writeFileSync(path.join(s.dir, 'src/a/user.txt'), 'mine\n');
    s.drive();
    assert.equal(s.read('src/a/user.txt'), 'mine\n');
    assert.doesNotMatch(s.git('log', '--name-only', '--format=', 'HEAD'), /user\.txt/);
  } finally {
    s.cleanup();
  }
});

test('what the user had staged stays staged and uncommitted when a step is not finished', () => {
  const staged = setup({}, { plan: ONE });
  try {
    mkdirSync(path.join(staged.dir, 'other'));
    writeFileSync(path.join(staged.dir, 'other/u.txt'), 'mine\n');
    staged.git('add', 'other/u.txt');
    staged.drive();
    assert.equal(staged.git('status', '--porcelain', '--', 'other'), 'A  other/u.txt', 'still staged, as the user left it');
    assert.doesNotMatch(staged.git('log', '--name-only', '--format=', 'HEAD'), /u\.txt/);
  } finally {
    staged.cleanup();
  }
});

test('a review starts only when the workers of its wave have ended', () => {
  const plan = `# P — plan\n\n**Status legend**: x\n\n${step('1', 'Make a', 'implement', 'none', 'test -f src/a/made.txt', 'src/a/', 'implementer')}\n${step('2', 'Make b', 'implement', '1', 'test -f src/b/made.txt', 'src/b/', 'implementer')}\n${step('3', 'Review', 'review', '1', "grep -Eq '^(PASS|NOTES)' docs/reviews/p.md", 'docs/reviews/p.md', 'reviewer')}`;
  const slow = "const until = Date.now() + 2500; while (Date.now() < until); write('../b-end', String(Date.now()));";
  run({ FAKE_DO: JSON.stringify({ 'src/b/': slow }) }, { plan }, (r, s) => {
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const review = s.events().find((e) => e.event === 'start' && e.reviewer).at;
    assert.ok(review >= Number(readFileSync(path.join(s.base, 'b-end'), 'utf8')));
  });
});

test('an interrupt ends every running session', async () => {
  const fake = FAKE.replace("let result;", "let result;\nfs.appendFileSync(path.join(__dirname, 'pids'), process.pid + '\\n');\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);");
  const s = setup({}, { fake });
  const pids = () => (existsSync(path.join(s.base, 'pids')) ? readFileSync(path.join(s.base, 'pids'), 'utf8').trim().split('\n').map(Number) : []);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const child = s.start();
    const exited = new Promise((r) => child.on('exit', r));
    for (let i = 0; i < 600 && pids().length < 2; i += 1) await sleep(100);
    assert.equal(pids().length, 2, 'two sessions run at once');
    child.kill('SIGINT');
    await exited;
    for (let i = 0; i < 50 && pids().some(alive); i += 1) await sleep(100);
    assert.deepEqual(pids().filter(alive), []);
  } finally {
    for (const pid of pids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    s.cleanup();
  }
});

test('in a shared checkout, a new file outside Own keeps the step open', () => {
  run({ FAKE_DO: JSON.stringify({ 'src/a/': "write('other/x.txt', 'x');" }) }, { plan: ONE }, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /outside Own[^\n]*other\/x\.txt/);
    assert.ok(!done(s, 1));
  });
});

test('a quoted DONE ahead of the real BLOCKED line does not count', () => {
  assert.equal(handoffResult('> result: DONE\nresult: BLOCKED'), 'BLOCKED');
  assert.equal(handoffResult('result: DONE\n- result: PARTIAL'), 'PARTIAL');
});

test('a worker that overwrites the user\'s uncommitted file outside Own does not finish the step', () => {
  const s = setup({ FAKE_DO: JSON.stringify({ 'src/a/': "write('other/notes.txt', 'theirs');" }) }, { plan: ONE });
  try {
    mkdirSync(path.join(s.dir, 'other'));
    writeFileSync(path.join(s.dir, 'other/notes.txt'), 'mine\n');
    const r = s.drive();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /other\/notes\.txt, which you had uncommitted/);
    assert.ok(!done(s, 1));
  } finally {
    s.cleanup();
  }
});

test('a result line is read in bold and as a list item', () => {
  for (const line of ['**result:** DONE', '- result: DONE', '**result**: DONE', '> `result: DONE`']) assert.equal(handoffResult(line), 'DONE', line);
});

test('opencode: an inline config that cannot be read stops the drive instead of being dropped', () => {
  run({ OPENCODE_CONFIG_CONTENT: '{ // a comment\n}' }, { fake: FAKE_OPENCODE, args: ['--host', 'opencode'] }, (r, s) => {
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /OPENCODE_CONFIG_CONTENT is not a JSON object/);
    assert.equal(s.calls().length, 0);
  });
});
