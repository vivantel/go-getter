// S6 of docs/plans/single-run-flow.md: the owner queue lives in the run record (blocking stops as owner, default proceeds, fyi informs,
// repeats are deduplicated) and `plan state` writes a State section that regenerates identically and keeps the agent's own lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { activeRun } from '../src/runs/record.mjs';
import { evaluatePreTool, evaluatePostTool } from '../src/hook.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const steps = '### 1 First — [x]\nClass: implement · Effort: low · Needs: none · Check: `true`\nDo: a.\nDone-when: a.\n\n### 2 Second — [ ]\nClass: implement · Effort: low · Needs: 1 · Check: `true`\nScope: src/\nDo: b.\nDone-when: b.\n';
const PLAN = `# P — plan\n\n**Status legend**: x\n\n${steps}`;

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-queue-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), PLAN);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home') };
  // The hook recognises `go-getter` only when it resolves to this checkout's CLI, so the test puts one on PATH.
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  symlinkSync(cli, path.join(bin, 'go-getter'));
  const saved = { PATH: process.env.PATH, GO_GETTER_HOME: process.env.GO_GETTER_HOME };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.GO_GETTER_HOME = env.GO_GETTER_HOME;
  return {
    dir, plan: path.join(dir, 'docs/plans/p.md'),
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' }),
    ask: (command) => { const r = evaluatePreTool(dir, { tool_name: 'Bash', tool_input: { command } }, 'claude-code'); return r.deny ? (r.reason ?? 'blocked') : null; },
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('the queue needs a run, and an item is added once however often it is repeated', () => {
  const s = setup();
  try {
    assert.equal(s.cli('plan', 'queue', 'add', '--class', 'fyi', '--question', 'x').status, 1, 'no run is active');
    assert.equal(s.cli('plan', 'run', 'docs/plans/p.md').status, 0);
    const a = s.cli('plan', 'queue', 'add', '--class', 'default', '--question', 'Squash or merge?', '--option', 'squash', '--option', 'merge', '--recommend', 'squash', '--proceeds', 'squash');
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /^queued q-/);
    const again = s.cli('plan', 'queue', 'add', '--class', 'default', '--question', '  squash or MERGE? ', '--recommend', 'squash');
    assert.match(again.stdout, /^already queued q-/);
    assert.equal(JSON.parse(s.cli('plan', 'queue', 'list', '--json').stdout).length, 1);
    assert.match(s.cli('plan', 'queue', 'add', '--class', 'default', '--question', 'no rec').stderr, /recommendation/);
  } finally { s.cleanup(); }
});

test('a blocking item stops the run as owner until answered; default and fyi items never stop it', () => {
  const s = setup();
  try {
    s.cli('plan', 'run', 'docs/plans/p.md');
    s.cli('plan', 'queue', 'add', '--class', 'default', '--question', 'D?', '--recommend', 'yes');
    s.cli('plan', 'queue', 'add', '--class', 'fyi', '--question', 'F');
    assert.match(s.cli('plan', 'run').stdout, /next: step 2/, 'default and fyi do not stop');
    const added = s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Which branch?', '--option', 'a', '--option', 'b', '--recommend', 'a');
    const id = /queued (q-\w+)/.exec(added.stdout)[1];
    const stopped = JSON.parse(s.cli('plan', 'run', '--json').stdout);
    assert.equal(stopped.stop.code, 'human-needed');
    assert.equal(stopped.stop.class, 'owner');
    assert.match(stopped.stop.reason, new RegExp(`${id}.*Which branch\\?.*recommended: a`));
    assert.equal(s.cli('plan', 'queue', 'answer', id, 'a').status, 0);
    assert.match(s.cli('plan', 'run').stdout, /next: step 2/, 'answered, so the run goes on');
  } finally { s.cleanup(); }
});

test('an agent may add to the queue but not answer a blocking item', () => {
  const s = setup();
  try {
    assert.equal(s.ask('go-getter plan queue add --class blocking --question "Q?"'), null);
    assert.equal(s.ask('go-getter plan queue list'), null);
    assert.match(s.ask('go-getter plan queue answer q-1 a'), /blocked/);
  } finally { s.cleanup(); }
});

test('plan state writes the section, regenerates identically, keeps the agent\'s lines, and --check tells when it is stale', () => {
  const s = setup();
  try {
    s.cli('plan', 'run', 'docs/plans/p.md');
    s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Which branch?', '--option', 'a', '--recommend', 'a');
    s.cli('plan', 'run');
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md', '--check').status, 1, 'no section yet');
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md').status, 0);
    const first = readFileSync(s.plan, 'utf8');
    assert.match(first, /^## State$/m);
    assert.match(first, /Steps of docs\/plans\/p\.md: 2 in all, 1 done, 0 in progress, 0 blocked, 0 moved, 1 pending\./);
    assert.match(first, /- Done: 1/);
    assert.match(first, /Last stop: human-needed \(owner\): queue item q-\w+ blocks the run/);
    assert.match(first, /- blocking q-\w+: Which branch\? \[options a; recommended a; open\]/);
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md', '--check').status, 0);
    assert.match(s.cli('plan', 'state', 'docs/plans/p.md').stdout, /unchanged/);
    assert.equal(readFileSync(s.plan, 'utf8'), first, 'the same inputs give the same file');
    writeFileSync(s.plan, first.replace('Open gaps: (the agent writes them here)', 'Open gaps: the branch name.').replace('Next: (the agent writes the next step here)', 'Next: step 2.'));
    s.cli('plan', 'queue', 'answer', /q-\w+/.exec(first)[0], 'a');
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md', '--check').status, 1, 'the answer changed the record');
    s.cli('plan', 'state', 'docs/plans/p.md');
    const second = readFileSync(s.plan, 'utf8');
    assert.match(second, /answered a/);
    assert.match(second, /Open gaps: the branch name\./);
    assert.match(second, /Next: step 2\./);
    assert.equal(second.split('## State').length, 2, 'one State section');
    const parsed = JSON.parse(s.cli('plan', 'status', '--json', 'docs/plans/p.md').stdout);
    assert.equal(parsed.total, 2, 'the section does not add or change steps');
  } finally { s.cleanup(); }
});

test('a blocking item that names a recommendation and what the run does meanwhile is filed as default and does not stop the run', () => {
  const s = setup();
  try {
    s.cli('plan', 'run', 'docs/plans/p.md');
    const r = s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Accept the rules?', '--recommend', 'yes', '--proceeds', 'step 2 goes on');
    assert.match(r.stdout, /queued q-\w+ \[default\]/);
    assert.match(s.cli('plan', 'run').stdout, /next: step 2/);
    const hard = s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Which secret?', '--recommend', 'a');
    assert.match(hard.stdout, /\[blocking\]/, 'no proceeds line: it stays blocking');
  } finally { s.cleanup(); }
});

test('the agent records an answer the person gave at the question tool, once per question asked, and not otherwise', () => {
  const s = setup();
  try {
    s.cli('plan', 'run', 'docs/plans/p.md');
    const id = /queued (q-\w+)/.exec(s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Q?', '--option', 'a', '--recommend', 'a').stdout)[1];
    assert.match(s.ask(`go-getter plan queue answer ${id} a`), /blocked/, 'no question was asked at the tool');
    evaluatePostTool(s.dir, { tool_name: 'AskUserQuestion', tool_input: {}, tool_response: 'ok' });
    assert.equal(s.ask(`go-getter plan queue answer ${id} a`), null, 'one question asked, one answer may be recorded');
    assert.match(s.ask(`go-getter plan queue answer ${id} b`), /blocked/, 'the second answer has no question behind it');
  } finally { s.cleanup(); }
});

test('with several blocking items open the stop names them all and `queue list` accepts a plan path', () => {
  const s = setup();
  try {
    s.cli('plan', 'run', 'docs/plans/p.md');
    s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'One?');
    s.cli('plan', 'queue', 'add', '--class', 'blocking', '--question', 'Two?');
    const stopped = JSON.parse(s.cli('plan', 'run', '--json').stdout);
    assert.match(stopped.stop.reason, /2 blocking items are open/);
    assert.equal(s.cli('plan', 'queue', 'list', 'docs/plans/p.md').status, 0);
  } finally { s.cleanup(); }
});

test('plan state puts the block under a State heading the plan already has, without a second heading', () => {
  const s = setup();
  try {
    writeFileSync(s.plan, `${PLAN}\n## State\n\nOpen gaps: the gain is not measured.\n\n## Later\n\nKept.\n`);
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md').status, 0);
    const text = readFileSync(s.plan, 'utf8');
    assert.equal(text.match(/^## State$/gm).length, 1, 'one State heading');
    assert.match(text, /^## State\n\n<!-- go-getter:state:begin -->\n[\s\S]*<!-- go-getter:state:end -->\n\nOpen gaps: the gain is not measured\.\n\n## Later\n\nKept\.\n$/m, 'the block is under the heading and the agent\'s lines follow it');
    assert.equal(text.split('Open gaps:').length, 2, 'no placeholder lines are added to a section that exists');
    assert.equal(s.cli('plan', 'state', 'docs/plans/p.md', '--check').status, 0);
  } finally { s.cleanup(); }
});
