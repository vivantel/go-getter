// S5 of docs/plans/single-run-flow.md: `plan run` is the one acting verb. With a run record it applies the record's stops; with none and an
// approved plan it opens a record; with none and an unapproved plan it stops as `owner` (`plan-unapproved`). `plan next`,
// `plan next --auto`, `plan start --auto` and `run *` are deprecated spellings; `plan status` and `plan next --json` start nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { activeRun } from '../src/runs/record.mjs';
import { evaluatePreTool } from '../src/hook.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const body = '### 1 First — [ ]\nIssue: #1\nClass: implement · Effort: low · Needs: none · Check: `true`\nDo: a.\nDone-when: a.\n';
const plan = (approval) => `# P — plan\n\n**Status legend**: x\n${approval ? `**Approval**: ${approval}\n` : ''}\n${body}`;

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-planrun-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/ok.md'), plan(''));
  writeFileSync(path.join(dir, 'docs/plans/pending.md'), plan('pending'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  symlinkSync(cli, path.join(bin, 'go-getter'));
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'home') };
  const saved = { PATH: process.env.PATH, GO_GETTER_HOME: process.env.GO_GETTER_HOME };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.GO_GETTER_HOME = env.GO_GETTER_HOME;
  const cliRun = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(cliRun('plan', 'approve', 'docs/plans/ok.md').status, 0);
  return {
    dir, cli: cliRun,
    ask: (command) => { const r = evaluatePreTool(dir, { tool_name: 'Bash', tool_input: { command } }, 'claude-code'); return r.deny ? (r.reason ?? 'blocked') : null; },
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('plan run on an approved plan with no record opens one and returns the first step', () => {
  const s = setup();
  try {
    assert.equal(activeRun(s.dir), null);
    const r = s.cli('plan', 'run', 'docs/plans/ok.md');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /next: step 1/);
    assert.ok(activeRun(s.dir), 'a run record was opened');
    assert.doesNotMatch(r.stderr, /deprecated/);
  } finally { s.cleanup(); }
});

test('plan run on an unapproved plan stops as owner with plan-unapproved and opens nothing', () => {
  const s = setup();
  try {
    const r = s.cli('plan', 'run', 'docs/plans/pending.md', '--json');
    assert.equal(r.status, 1);
    const j = JSON.parse(r.stdout);
    assert.equal(j.stop.code, 'plan-unapproved');
    assert.equal(j.stop.class, 'owner');
    assert.match(j.stop.reason, /go-getter plan approve/);
    assert.equal(activeRun(s.dir), null);
    assert.equal(j.steps, undefined, 'it lists no steps');
  } finally { s.cleanup(); }
});

test('plan run with a record applies the record: two attempts stop it, and the plan need not be named', () => {
  const s = setup();
  try {
    assert.equal(s.cli('plan', 'run', 'docs/plans/ok.md').status, 0);
    s.cli('plan', 'attempt', '1');
    s.cli('plan', 'attempt', '1');
    const r = s.cli('plan', 'run');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /stop \(red-attempts\)/);
  } finally { s.cleanup(); }
});

test('the deprecated spellings act as plan run and say so', () => {
  for (const args of [['plan', 'next', 'docs/plans/ok.md'], ['plan', 'next', '--auto', 'docs/plans/ok.md']]) {
    const s = setup();
    try {
      const r = s.cli(...args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /next: step 1/, args.join(' '));
      assert.match(r.stderr, /deprecated, use go-getter plan run/, args.join(' '));
      assert.ok(activeRun(s.dir), `${args.join(' ')} opened a record`);
    } finally { s.cleanup(); }
  }
  const s = setup();
  try {
    const r = s.cli('plan', 'start', '--auto', 'docs/plans/ok.md');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /deprecated, use go-getter plan run/);
    const legacy = s.cli('run', 'status');
    assert.match(legacy.stderr, /deprecated, use go-getter plan run/);
  } finally { s.cleanup(); }
});

test('plan status and plan next --json read and start nothing', () => {
  const s = setup();
  try {
    assert.equal(s.cli('plan', 'status', 'docs/plans/ok.md').status, 0);
    const j = s.cli('plan', 'next', '--json', 'docs/plans/ok.md');
    assert.equal(j.status, 0, j.stderr);
    assert.ok(Array.isArray(JSON.parse(j.stdout)));
    assert.equal(activeRun(s.dir), null);
  } finally { s.cleanup(); }
});

test('the hook: an agent may plan run an approved plan or continue a run, never with --grant or an unapproved plan', () => {
  const s = setup();
  try {
    assert.equal(s.ask('go-getter plan run docs/plans/ok.md --hours 2'), null);
    assert.match(s.ask('go-getter plan run docs/plans/ok.md --grant git-push'), /blocked/);
    assert.match(s.ask('go-getter plan run docs/plans/pending.md'), /blocked/);
    assert.match(s.ask('go-getter plan run'), /blocked/, 'no run and no plan named');
    s.cli('plan', 'run', 'docs/plans/ok.md');
    assert.equal(s.ask('go-getter plan run'), null, 'a run is active: this only continues it');
    assert.equal(s.ask('go-getter plan run --json'), null);
    assert.match(s.ask('go-getter plan run --grant git-push'), /blocked/);
  } finally { s.cleanup(); }
});
