// `plan drive` (prototype): the run loop as a script. A fake worker stands in for the model sessions, so the test proves the loop:
// one session per group, the files committed, the Check run by finish-step, the review written, and a stop that names its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { handoffResult, reviewVerdict, importantFindings, sessionUsage, verdictFirst } from '../src/runs/drive.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const step = (id, title, cls, needs, check, scope, executor) => `### ${id} ${title} — [ ]\nClass: ${cls} · Effort: low · Needs: ${needs} · Check: \`${check}\`\nScope: ${scope}\nRun: Wave ${id} · Cluster: c${id} · Owns: ${scope} · Executor: ${executor}\nDo: make it.\nDone-when: the Check passes.\n`;
const PLAN = `# P — plan\n\n**Status legend**: x\n\n${step('1', 'Make a', 'implement', 'none', 'test -f src/a/made.txt', 'src/a/', 'implementer')}\n${step('2', 'Make b', 'implement', 'none', 'test -f src/b/made.txt', 'src/b/', 'implementer')}\n${step('3', 'Review', 'review', '1, 2', "grep -Eq '^(PASS|NOTES)' docs/reviews/p.md", 'docs/reviews/p.md', 'reviewer')}`;

// The fake: a reviewer (it is given read-only tools) replies FAKE_REVIEW; a worker writes made.txt under each Own path and replies
// DONE, or replies BLOCKED and writes nothing when FAKE_MODE is blocked. Every call is appended to calls.log beside it.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const a = process.argv.slice(2); const prompt = a[a.indexOf('-p') + 1];
const reviewer = a.includes('Read,Glob,Grep');
fs.appendFileSync(path.join(__dirname, 'calls.log'), (reviewer ? 'reviewer' : 'worker') + ' ' + JSON.stringify(a.filter((x) => x !== prompt)) + '\\n');
let result;
if (reviewer) result = process.env.FAKE_REVIEW || 'PASS\\nnone';
else if (process.env.FAKE_MODE === 'blocked') result = 'result: BLOCKED, a file outside Own is needed\\nproven: none\\nnext: ask the owner';
else {
  for (const m of prompt.matchAll(/^Own: (.+)$/gm)) for (const p of m[1].split(',').map((s) => s.trim())) { fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(path.join(p, 'made.txt'), 'x\\n'); }
  result = 'result: DONE\\nproven: true=0\\nnext: none';
}
console.log(JSON.stringify({ result, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } }));
`;

function setup(extraEnv = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-drive-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PLAN);
  const fake = path.join(base, 'fake-claude');
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Owner');
  git('config', 'user.email', 'owner@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'docs: a plan');
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home'), GO_GETTER_DRIVE_CLAUDE: fake, ...extraEnv };
  return {
    dir, git,
    read: (p) => readFileSync(path.join(dir, p), 'utf8'),
    calls: () => (existsSync(path.join(base, 'calls.log')) ? readFileSync(path.join(base, 'calls.log'), 'utf8').trim().split('\n') : []),
    drive: (...args) => spawnSync(process.execPath, [cli, 'plan', 'drive', 'docs/plans/p.md', ...args], { cwd: dir, env, encoding: 'utf8' }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('a drive runs each group in one session, commits, checks, reviews, and ends the run', () => {
  const s = setup();
  try {
    const r = s.drive('--claude-arg', '--model', '--claude-arg', 'sonnet');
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
    assert.ok(calls.every((c) => c.includes('"--model","sonnet"')), '--claude-arg reaches every session');
    assert.ok(calls.filter((c) => c.startsWith('worker')).every((c) => c.includes('"--tools","Read,Write,Edit,Glob,Grep,Bash"')), 'a worker gets the tools of its work only');
    assert.ok(calls.at(-1).includes('"--tools","Read,Glob,Grep"'), 'a reviewer gets read tools only');
    assert.ok(calls.at(-1).startsWith('reviewer'), 'the reviewer runs after the steps it reads');
  } finally {
    s.cleanup();
  }
});

test('a worker that is BLOCKED twice stops the drive, with the step named and nothing marked', () => {
  const s = setup({ FAKE_MODE: 'blocked' });
  try {
    const r = s.drive('--max-concurrent', '1');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /drive: stopped \(step 1: result: BLOCKED/);
    assert.equal(s.calls().length, 2, 'one worker and one second worker, then no more');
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
  assert.equal(reviewVerdict('I have read it all.\n\nNOTES\na:1, nit, x'), 'NOTES', 'a sentence before the verdict is passed over');
  assert.equal(verdictFirst('I have read it all.\n\n**PASS**\nnone'), 'PASS\nnone', 'the verdict file starts at the verdict word, which a Check reads');
  assert.equal(verdictFirst('fine'), 'NOTES\nfine');
  assert.deepEqual(importantFindings('PASS\na:1, nit, x\nb:2, important, y'), ['b:2, important, y']);
  assert.deepEqual(sessionUsage({ total_cost_usd: 1.5, modelUsage: { a: { inputTokens: 1, outputTokens: 1 }, b: { cacheReadInputTokens: 5, cacheCreationInputTokens: 3 } } }), { tokens: 10, usd: 1.5 });
});
