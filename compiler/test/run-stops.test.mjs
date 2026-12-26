// Stop rules of an autonomous run (decision 0130 items 6-8, step 4 of the autonomous-run plan).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { evaluatePreTool } from '../src/hook.mjs';
import { startRun, activeRun, lastRun, endRun } from '../src/runs/record.mjs';
import { recordApproval } from '../src/plan-approval.mjs';
import { nextInRun } from '../src/runs/next.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'compiler/bin/go-getter.mjs');
const step = (i, extra = '', marker = ' ') => `### ${i} Step ${i} — [${marker}]\nClass: implement · Effort: low · Needs: none · Check: \`true\`${extra}\nDo: x.\nDone-when: done ${i}.\n`;
const PLAN = (steps) => `# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`;
const GATE = 'builtin:gate-command classes=irreversible,outward';

function setup(plan = PLAN([step(1), step(2), step(3)])) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-stops-')));
  const dir = path.join(base, 'proj');
  for (const rel of ['docs/guardrails', 'docs/plans']) mkdirSync(path.join(dir, rel), { recursive: true });
  writeFileSync(path.join(dir, 'docs/plans/p.md'), plan);
  writeFileSync(path.join(dir, 'docs/guardrails/gated.md'), `---\nid: gated\ntitle: gated\nstatus: active\ndate: 2026-10-05\ntags: [guardrail]\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: gated\n      run: "${GATE}"\n---\n\n## Guardrail\n\nAsk.\n`);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  symlinkSync(cli, path.join(base, 'go-getter')); // go-getter on PATH, as the hook recognises it
  const saved = { PATH: process.env.PATH, GO_GETTER_HOME: process.env.GO_GETTER_HOME };
  process.env.PATH = `${base}${path.delimiter}${saved.PATH}`;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return {
    dir,
    start: (opts = {}) => startRun(dir, { plan: 'docs/plans/p.md', steps: ['1', '2', '3'], ...opts }),
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env: process.env }),
    cleanup: () => {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('without a run there is nothing to do next', () => {
  const s = setup();
  try {
    assert.equal(nextInRun(s.dir).stop.code, 'no-run');
  } finally { s.cleanup(); }
});

test('next gives the first step not done and the finished range reports done', () => {
  const s = setup(PLAN([step(1, '', 'x'), step(2), step(3)]));
  try {
    s.start();
    const r = nextInRun(s.dir);
    assert.equal(r.step.id, '2');
    assert.equal(r.step.check, 'true');
    writeFileSync(path.join(s.dir, 'docs/plans/p.md'), PLAN([step(1, '', 'x'), step(2, '', 'x'), step(3, '', 'x')]));
    assert.deepEqual(nextInRun(s.dir), { done: true });
  } finally { s.cleanup(); }
});

test('a step needing a human stops the run and is never skipped for a later step', () => {
  const s = setup(PLAN([step(1), step(2, ' · Human: owner decision'), step(3)]));
  try {
    s.start();
    writeFileSync(path.join(s.dir, 'docs/plans/p.md'), PLAN([step(1, '', 'x'), step(2, ' · Human: owner decision'), step(3)]));
    const r = nextInRun(s.dir);
    assert.equal(r.stop.code, 'human-needed');
    assert.equal(r.stop.step, '2');
    assert.match(r.stop.reason, /owner decision/);
    assert.equal(activeRun(s.dir).stop.code, 'human-needed', 'the stop is recorded for the report');
    const blocked = setup(PLAN([step(1, '', '!'), step(2)]));
    try {
      blocked.start({ steps: ['1', '2'] });
      assert.equal(nextInRun(blocked.dir).stop.code, 'human-needed');
    } finally { blocked.cleanup(); }
  } finally { s.cleanup(); }
});

test('two failed fix attempts on one step stop the run; another step is not charged', () => {
  const s = setup();
  try {
    s.start();
    assert.equal(s.cli('run', 'attempt', '1').status, 0);
    assert.equal(nextInRun(s.dir).step.id, '1');
    s.cli('run', 'attempt', '1');
    const r = nextInRun(s.dir);
    assert.equal(r.stop.code, 'red-attempts');
    assert.equal(r.stop.step, '1');
    assert.deepEqual(activeRun(s.dir).counters.attempts, { 1: 2 });
    assert.notEqual(s.cli('run', 'attempt', '9').status, 0, 'a step outside the range is refused');
    const out = s.cli('run', 'next');
    assert.equal(out.status, 1);
    assert.match(out.stdout, /stop \(red-attempts\)/);
  } finally { s.cleanup(); }
});

test('a denial inside a run is recorded by guardrail, and a repeat on one step no longer stops the run (plan step S7)', () => {
  const s = setup();
  try {
    s.start();
    const force = () => evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } }, 'codex');
    assert.ok(force().deny);
    assert.equal(nextInRun(s.dir).step.id, '1', 'one denial does not stop');
    assert.deepEqual(activeRun(s.dir).counters.denials, { 1: { gated: 1 } });
    assert.ok(force().deny);
    const r = nextInRun(s.dir);
    assert.equal(r.step.id, '1', 'a second denial does not stop either');
    assert.deepEqual(activeRun(s.dir).counters.denials, { 1: { gated: 2 } }, 'the count is kept for the report');
  } finally { s.cleanup(); }
});

test('the spend cap stops the run from the telemetry cost since it started', () => {
  const s = setup();
  try {
    s.start({ spendCapUsd: 1 });
    mkdirSync(path.join(s.dir, '.go-getter/state'), { recursive: true });
    const line = (cost) => JSON.stringify({ ts: new Date(Date.now() + 1000).toISOString(), event: 'step', cost });
    writeFileSync(path.join(s.dir, '.go-getter/state/telemetry.jsonl'), `${line(0.4)}\n`);
    assert.equal(nextInRun(s.dir).step.id, '1');
    writeFileSync(path.join(s.dir, '.go-getter/state/telemetry.jsonl'), `${line(0.4)}\n${line(0.7)}\n`);
    assert.equal(nextInRun(s.dir).stop.code, 'spend-cap');
  } finally { s.cleanup(); }
});

test('the hook still refuses an agent starting a run without approval, allows ending it (any actor may), and run attempt is allowed', () => {
  const s = setup();
  try {
    const ask = (command) => evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command } }, 'codex');
    assert.ok(!ask('go-getter run end').deny, 'ending only removes authority');
    assert.ok(ask('go-getter run start docs/plans/p.md').deny);
    assert.ok(!ask('go-getter run attempt 1').deny);
    assert.ok(!ask('go-getter run next').deny);
    assert.match(readFileSync(path.join(root, 'compiler/src/commands/run.mjs'), 'utf8'), /next \[--json\] \| attempt/);
  } finally { s.cleanup(); }
});

test('run start refuses while a spend cap is set and telemetry recording is off, and starts once it is on', () => {
  const s = setup();
  try {
    const decision = (extra) => writeFileSync(path.join(s.dir, 'docs/decisions/0001-x.md'), `---\nid: 0001-x\ntitle: x\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  routing-start-tiers: {implement: small}\n  headless-spend-cap-usd: "5"\n${extra}---\n\n## Decision\n\nx\n`);
    mkdirSync(path.join(s.dir, 'docs/decisions'), { recursive: true });
    decision('');
    const off = s.cli('run', 'start', 'docs/plans/p.md');
    assert.equal(off.status, 1);
    assert.match(off.stderr, /telemetry recording is off/);
    assert.equal(activeRun(s.dir), null);
    decision('  telemetry-recording: metadata-log\n');
    const on = s.cli('run', 'start', 'docs/plans/p.md');
    assert.equal(on.status, 0, on.stderr);
    assert.equal(activeRun(s.dir).spendCapUsd, 5);
  } finally { s.cleanup(); }
});

test('run start without --grant takes the shapes of the adopted run-grants answer, stored as one comma-separated string', () => {
  const s = setup();
  try {
    mkdirSync(path.join(s.dir, 'docs/decisions'), { recursive: true });
    writeFileSync(path.join(s.dir, 'docs/decisions/0001-g.md'), '---\nid: 0001-g\ntitle: g\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  run-grants: git-push, pr-create, pr-merge, pr-close\n---\n\n## Decision\n\nx\n');
    const r = s.cli('run', 'start', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(activeRun(s.dir).grants, ['git-push', 'pr-create', 'pr-merge', 'pr-close']);
  } finally { s.cleanup(); }
});

test('a plan-class step stops the run by default, and a later plan-class step is not offered in parallel', () => {
  const s = setup(PLAN([step(1).replace('Class: implement', 'Class: plan'), step(2)]));
  try {
    s.start({ steps: ['1', '2'] });
    const r = nextInRun(s.dir);
    assert.equal(r.stop.code, 'human-needed');
    assert.match(r.stop.reason, /plan-class step.*sign-off/);
  } finally { s.cleanup(); }
  const t = setup(PLAN([step(1), step(2).replace('Class: implement', 'Class: plan')]));
  try {
    t.start({ steps: ['1', '2'] });
    assert.deepEqual(nextInRun(t.dir).steps.map((x) => x.id), ['1']);
  } finally { t.cleanup(); }
});

test('plan stop names the run it ends, and given a plan that is not the active run\'s it refuses and names that run', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/other.md'), PLAN([step(1)]));
    s.start();
    const refused = s.cli('plan', 'stop', 'docs/plans/other.md');
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /plan stop: the active run is on docs\/plans\/p\.md, not docs\/plans\/other\.md/);
    assert.ok(activeRun(s.dir), 'the run of the other plan is still active');
    const named = s.cli('plan', 'stop', 'docs/plans/p.md');
    assert.equal(named.status, 0, named.stderr);
    assert.match(named.stdout, /run ended: plan docs\/plans\/p\.md/);
    assert.equal(activeRun(s.dir), null);
    s.start();
    const bare = s.cli('plan', 'stop');
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /run ended: plan docs\/plans\/p\.md/);
    assert.equal(activeRun(s.dir), null);
    const none = s.cli('plan', 'stop', 'docs/plans/p.md');
    assert.equal(none.status, 1);
    assert.match(none.stdout, /no run is active/);
    const two = s.cli('plan', 'stop', 'docs/plans/p.md', 'docs/plans/other.md');
    assert.equal(two.status, 2);
    assert.match(two.stderr, /\| stop \[plan\]/, 'the usage shows the plan argument');
  } finally { s.cleanup(); }
});

test('plan stop <plan> refuses a plan that is not the timed-out run\'s and names that run', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/other.md'), PLAN([step(1)]));
    startRun(s.dir, { plan: 'docs/plans/p.md', steps: ['1', '2', '3'], hours: 1 }, { now: () => new Date(Date.now() - 5 * 3600_000) });
    const refused = s.cli('plan', 'stop', 'docs/plans/other.md');
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /plan stop: the run that timed out is on docs\/plans\/p\.md, not docs\/plans\/other\.md; nothing is ended\. End that run with: go-getter plan stop docs\/plans\/p\.md/);
  } finally { s.cleanup(); }
});

test('the refusal of plan run on another plan names the stop command with the active run\'s plan', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/other.md'), PLAN([step(1)]));
    s.start();
    const r = s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a run is active on docs\/plans\/p\.md, not docs\/plans\/other\.md \(started [^)]+\); if you took over this folder for new work, end it with: go-getter plan stop docs\/plans\/p\.md/);
  } finally { s.cleanup(); }
});

// A pool slot is reused: the run on the earlier work stays keyed to the folder, and must not refuse the next plan.
const onBranch = (s, name) => execFileSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${name}`], { cwd: s.dir });
const approve = (s, rel) => recordApproval(path.join(s.dir, rel), { by: 'a person' });
const other = (s) => {
  writeFileSync(path.join(s.dir, 'docs/plans/other.md'), PLAN([step(1)]));
  approve(s, 'docs/plans/other.md');
};

test('plan run on another plan replaces a run whose branches the worktree has left', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a', grants: ['pr-create'] });
    onBranch(s, 'feat/b');
    const r = s.cli('plan', 'run', 'docs/plans/other.md');
    assert.match(r.stderr, /the run on docs\/plans\/p\.md was left on feat\/a and this worktree is on feat\/b; it is ended as replaced/);
    assert.equal(activeRun(s.dir).plan, 'docs/plans/other.md');
    assert.deepEqual(activeRun(s.dir).grants, [], 'no permission carries over');
    assert.equal(lastRun(s.dir).endReason, 'replaced');
  } finally { s.cleanup(); }
});

test('a run that changed branch between its steps is still not replaced from any of them', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/step-2');
    s.cli('plan', 'run', 'docs/plans/p.md');
    assert.deepEqual(activeRun(s.dir).branches, ['feat/a', 'feat/step-2']);
    for (const b of ['feat/a', 'feat/step-2']) {
      onBranch(s, b);
      const r = s.cli('plan', 'run', 'docs/plans/other.md');
      assert.equal(r.status, 1);
      assert.match(r.stderr, /a run is active on docs\/plans\/p\.md/);
    }
  } finally { s.cleanup(); }
});

test('the run stays when the other plan cannot open', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/other.md'), PLAN([step(1, '', 'x')]));
    approve(s, 'docs/plans/other.md');
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/b');
    s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(activeRun(s.dir).plan, 'docs/plans/p.md');
  } finally { s.cleanup(); }
});

test('the same plan spelled through a symlink never replaces its own run', () => {
  const s = setup();
  try {
    symlinkSync(path.join(s.dir, 'docs'), path.join(s.dir, 'alias'));
    approve(s, 'docs/plans/p.md');
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/b');
    s.cli('plan', 'run', 'alias/plans/p.md');
    assert.equal(activeRun(s.dir).plan, 'docs/plans/p.md');
  } finally { s.cleanup(); }
});

test('a bare plan run on a new branch does not tie the old run to it', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/b');
    s.cli('plan', 'run');
    assert.deepEqual(activeRun(s.dir).branches, ['feat/a']);
    s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(activeRun(s.dir).plan, 'docs/plans/other.md');
  } finally { s.cleanup(); }
});

test('the hook checks an agent naming another plan during a run as a start', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/unapproved.md'), PLAN([step(1)]));
    s.start();
    const denied = (command) => JSON.stringify(evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command } }, 'codex') ?? null);
    for (const command of ['go-getter plan run docs/plans/unapproved.md', 'git switch -c x && go-getter plan run docs/plans/unapproved.md --hours 72']) assert.match(denied(command), /blocked/, command);
    for (const command of ['go-getter plan run', 'go-getter plan run docs/plans/p.md']) assert.doesNotMatch(denied(command), /blocked/, command);
  } finally { s.cleanup(); }
});

test('only an approved plan under docs/plans replaces a run, however the command names it', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/unapproved.md'), PLAN([step(1)]));
    writeFileSync(path.join(s.dir, 'evil.md'), PLAN([step(1)]));
    approve(s, 'evil.md');
    other(s);
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/b');
    for (const args of [['run', 'docs/plans/unapproved.md'], ['run', 'evil.md'], ['run', 'docs/plans/other.md', '--grant', 'pr-create'], ['next', '--auto', '--json', 'evil.md']]) {
      s.cli('plan', ...args);
      assert.equal(activeRun(s.dir).plan, 'docs/plans/p.md', args.join(' '));
    }
  } finally { s.cleanup(); }
});

const git = (s, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: s.dir, encoding: 'utf8' });

test('a successful finish-step records the branch, so the run is not replaced from it', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    git(s, 'config', 'user.name', 't');
    git(s, 'config', 'user.email', 't@example.com');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'base');
    s.start({ branch: 'feat/a' });
    git(s, 'switch', '-qc', 'feat/step-1');
    const done = s.cli('plan', 'finish-step', '1', 'docs/plans/p.md', '--no-push');
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(activeRun(s.dir).branches, ['feat/a', 'feat/step-1']);
    const r = s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a run is active on docs\/plans\/p\.md/);
  } finally { s.cleanup(); }
});

test('a detached HEAD never replaces a run', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'base');
    s.start({ branch: 'feat/a' });
    git(s, 'checkout', '-q', '--detach');
    const r = s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a run is active on docs\/plans\/p\.md/);
    assert.equal(activeRun(s.dir).plan, 'docs/plans/p.md');
  } finally { s.cleanup(); }
});

test('a run with no recorded branch is never replaced, nor given one later', () => {
  const s = setup();
  try {
    other(s);
    onBranch(s, 'feat/a');
    s.start();
    s.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal(activeRun(s.dir).branches, undefined);
    onBranch(s, 'feat/b');
    const r = s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a run is active on docs\/plans\/p\.md/);
  } finally { s.cleanup(); }
});

test('the hook lets an agent in a subdirectory continue the run naming its plan relatively', () => {
  const s = setup();
  try {
    s.start();
    const run = (command, cwd) => JSON.stringify(evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command }, cwd }, 'codex') ?? null);
    assert.doesNotMatch(run('go-getter plan run ../plans/p.md', path.join(s.dir, 'docs/guardrails')), /blocked/);
    assert.match(run('go-getter plan run ../plans/q.md', path.join(s.dir, 'docs/guardrails')), /blocked/);
  } finally { s.cleanup(); }
});

test('a run opened by plan run records its branch, a same-named tag or not, and is replaced only from another', () => {
  const s = setup();
  try {
    other(s);
    approve(s, 'docs/plans/p.md');
    onBranch(s, 'v1');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'base');
    git(s, 'tag', 'v1');
    s.cli('plan', 'run', 'docs/plans/p.md');
    assert.deepEqual(activeRun(s.dir).branches, ['v1']);
    assert.equal(s.cli('plan', 'run', 'docs/plans/other.md').status, 1);
    git(s, 'switch', '-qc', 'feat/b');
    s.cli('plan', 'run', 'docs/plans/other.md');
    assert.equal(activeRun(s.dir).plan, 'docs/plans/other.md');
  } finally { s.cleanup(); }
});

test('plan start and a red finish-step keep the branch', () => {
  const s = setup(PLAN([step(1), step(2)]).replace('Check: `true`', 'Check: `false`'));
  try {
    onBranch(s, 'feat/a');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/start');
    s.cli('plan', 'start', '2', 'docs/plans/p.md');
    onBranch(s, 'feat/red');
    assert.equal(s.cli('plan', 'finish-step', '1', 'docs/plans/p.md', '--no-push').status, 1);
    assert.deepEqual(activeRun(s.dir).branches, ['feat/a', 'feat/start', 'feat/red']);
  } finally { s.cleanup(); }
});

test('startRun replaces only the run it was told to', () => {
  const s = setup();
  try {
    const first = s.start();
    assert.throws(() => startRun(s.dir, { plan: 'docs/plans/p.md', steps: ['1'] }, { replace: '2000-01-01T00:00:00.000Z' }), /already active/);
    assert.equal(activeRun(s.dir).startedAt, first.startedAt);
  } finally { s.cleanup(); }
});

test('the hook checks next --auto --json naming another plan as a start', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/unapproved.md'), PLAN([step(1)]));
    s.start();
    const r = evaluatePreTool(s.dir, { tool_name: 'Bash', tool_input: { command: 'go-getter plan next --auto --json docs/plans/unapproved.md' } }, 'codex');
    assert.match(JSON.stringify(r ?? null), /blocked/);
  } finally { s.cleanup(); }
});

test('the refusal says what stops a replacement, and a plan missing from the branch is named', () => {
  const s = setup();
  try {
    writeFileSync(path.join(s.dir, 'docs/plans/unapproved.md'), PLAN([step(1)]));
    onBranch(s, 'feat/a');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'base');
    s.start({ branch: 'feat/a' });
    onBranch(s, 'feat/b');
    assert.match(s.cli('plan', 'run', 'docs/plans/unapproved.md').stderr, /left behind, but docs\/plans\/unapproved\.md has no recorded approval/);
    onBranch(s, 'feat/a');
    git(s, 'checkout', '-q', '--detach');
    assert.match(s.cli('plan', 'run', 'docs/plans/unapproved.md').stderr, /HEAD is detached: switch to your own branch/);
    rmSync(path.join(s.dir, 'docs/plans/p.md'));
    assert.match(s.cli('plan', 'run').stderr, /the active run's plan docs\/plans\/p\.md is not on this branch/);
  } finally { s.cleanup(); }
});

test('plan stop takes the plan named from the root while in a subdirectory', () => {
  const s = setup();
  try {
    s.start();
    const r = spawnSync(process.execPath, [cli, 'plan', 'stop', 'docs/plans/p.md'], { cwd: path.join(s.dir, 'docs'), encoding: 'utf8', env: process.env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(activeRun(s.dir), null);
  } finally { s.cleanup(); }
});

test('a plan that arrives with the default branch merge is not reported as missing', () => {
  const s = setup();
  try {
    const origin = path.join(s.dir, '..', 'origin.git');
    git(s, 'config', 'user.name', 't');
    git(s, 'config', 'user.email', 't@example.com');
    git(s, 'commit', '-qm', 'empty', '--allow-empty');
    git(s, 'branch', 'feat/old');
    git(s, 'add', '-A');
    git(s, 'commit', '-qm', 'plan');
    git(s, 'init', '-q', '--bare', '-b', 'main', origin);
    git(s, 'remote', 'add', 'origin', origin);
    git(s, 'push', '-q', 'origin', 'main');
    git(s, 'remote', 'set-head', 'origin', 'main');
    git(s, 'switch', '-q', 'feat/old');
    s.start({ branch: 'feat/old' });
    const r = s.cli('plan', 'run');
    assert.doesNotMatch(r.stderr, /is not on this branch/);
    assert.match(r.stdout, /next: step 1/);
  } finally { s.cleanup(); }
});

test('plan stop still reports a run that went with its released pool slot', () => {
  const s = setup();
  try {
    s.start();
    endRun(s.dir, { reason: 'slot released' });
    const r = s.cli('plan', 'stop', 'docs/plans/p.md');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /run ended: plan docs\/plans\/p\.md/);
  } finally { s.cleanup(); }
});
