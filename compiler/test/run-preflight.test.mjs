// Step 7 of run-plan-efficiency: `go-getter plan run` runs a preflight when it opens a run, so a run fails at the start and not at the
// merge. One fixture per finding (a live claim, an expired claim, a step with no Scope, a class routed to a person, CI path filters
// that miss the plan), a clean fixture, and a repeat that queues nothing twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { activeRun } from '../src/runs/record.mjs';
import { openRun } from '../src/runs/open.mjs';
import { runPreflight, workflowTriggers } from '../src/runs/preconditions.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const step = (id, { cls = 'implement', scope = 'src/a.mjs', repo = null, marker = ' ' } = {}) =>
  `### ${id} Step ${id} — [${marker}]\n${repo ? `Repo: ${repo}\n` : ''}Class: ${cls} · Effort: low · Needs: none · Check: \`true\`\n${scope ? `Scope: ${scope}\n` : ''}Do: work.\nDone-when: done.\n`;
const plan = (...steps) => `# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`;

function setup(text) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-preflight-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
  const file = path.join(dir, 'docs/plans/p.md');
  writeFileSync(file, text);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  const saved = process.env.GO_GETTER_HOME;
  process.env.GO_GETTER_HOME = path.join(base, 'home');
  return {
    dir, file,
    claim: (unit, expires) => writeFileSync(path.join(dir, '.git/go-getter-claims.json'), JSON.stringify({ claims: { [unit]: { scope: ['src/z.mjs'], stem: unit.split('#')[0], worktree: dir, expires } } })),
    workflow: (name, body) => {
      mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
      writeFileSync(path.join(dir, '.github/workflows', name), body);
    },
    queue: () => activeRun(dir)?.queue ?? [],
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: { ...process.env }, encoding: 'utf8' }),
    cleanup: () => {
      saved === undefined ? delete process.env.GO_GETTER_HOME : (process.env.GO_GETTER_HOME = saved);
      rmSync(base, { recursive: true, force: true });
    },
  };
}
const HOUR = 3_600_000;
const kinds = (pre) => pre.findings.map((f) => f.kind);

test('a clean plan opens with no finding, no queue item and no summary line', () => {
  const s = setup(plan(step(1), step(2, { scope: 'src/b.mjs' })));
  try {
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(preflight.findings, []);
    assert.deepEqual(preflight.lines, []);
    assert.deepEqual(s.queue(), []);
  } finally { s.cleanup(); }
});

test('a live claim from this worktree that is not a unit of the run is a blocking item naming its release', () => {
  const s = setup(plan(step(1)));
  try {
    s.claim('other#3', new Date(Date.now() + HOUR).toISOString());
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['claim-live']);
    const [item] = s.queue();
    assert.equal(item.class, 'blocking');
    assert.match(item.question, /other#3/);
    assert.match(item.question, /go-getter work release other#3/);
    assert.equal(preflight.lines.length, 1);
    assert.match(preflight.lines[0], /other#3/);
  } finally { s.cleanup(); }
});

test("the run's own claimed unit is not a finding", () => {
  const s = setup(plan(step(1)));
  try {
    s.claim('p#1', new Date(Date.now() + HOUR).toISOString());
    assert.deepEqual(openRun(s.dir, s.file).preflight.findings, []);
    assert.deepEqual(s.queue(), []);
  } finally { s.cleanup(); }
});

test('an expired claim from this worktree only informs', () => {
  const s = setup(plan(step(1)));
  try {
    s.claim('other#3', new Date(Date.now() - 48 * HOUR).toISOString());
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['claim-expired']);
    const [item] = s.queue();
    assert.equal(item.class, 'fyi');
    assert.match(item.question, /other#3/);
  } finally { s.cleanup(); }
});

test('pending steps with no Scope are a default item that goes on; a done step is not named', () => {
  const s = setup(plan(step(1, { scope: null, marker: 'x' }), step(2, { scope: null }), step(3)));
  try {
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['no-scope']);
    assert.deepEqual(preflight.findings[0].steps, ['2']);
    const [item] = s.queue();
    assert.equal(item.class, 'default');
    assert.match(item.question, /step 2\b/);
    assert.match(item.question, /Scope/);
    assert.ok(item.recommendation);
    assert.ok(item.options.some((o) => /Scope/.test(o)), 'the alternative is to add a Scope line');
  } finally { s.cleanup(); }
});

test('a class the router sends to a person is a blocking item naming the class and its steps', () => {
  const s = setup(plan(step(1, { cls: 'review' }), step(2, { cls: 'review', scope: 'src/b.mjs' })));
  try {
    const { preflight } = openRun(s.dir, s.file, {}, { route: (cls) => (cls === 'review' ? { action: 'human', reason: 'no routing class for "review"' } : { action: 'delegate' }) });
    assert.deepEqual(kinds(preflight), ['human-route']);
    const [item] = s.queue();
    assert.equal(item.class, 'blocking');
    assert.match(item.question, /review/);
    assert.match(item.question, /steps? 1, 2/);
  } finally { s.cleanup(); }
});

test('adopted routing with no start tier for a class of the plan is read from the project', () => {
  const s = setup(plan(step(1, { cls: 'review' })));
  try {
    mkdirSync(path.join(s.dir, 'docs/decisions'), { recursive: true });
    writeFileSync(path.join(s.dir, 'docs/decisions/0001-x.md'), '---\nid: 0001-x\ntitle: x\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n  routing-start-tiers: {implement: small}\n---\n\n## Decision\n\nx\n');
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['human-route']);
    assert.match(s.queue()[0].question, /review/);
  } finally { s.cleanup(); }
});

const FILTERED = (paths) => `name: Docs\non:\n  push:\n    branches: [main]\n    paths:\n${paths.map((p) => `      - '${p}'`).join('\n')}\n  pull_request:\n    paths: [${paths.map((p) => `"${p}"`).join(', ')}]\njobs:\n  a:\n    runs-on: ubuntu-latest\n`;

test('workflows whose path filters all miss the pending Scope are a default item naming them', () => {
  const s = setup(plan(step(1), step(2, { scope: 'lib/x.mjs', repo: 'elsewhere' })));
  try {
    s.workflow('docs.yml', FILTERED(['docs/**', 'README.md']));
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['ci-miss']);
    assert.deepEqual(preflight.findings[0].workflows, ['Docs (docs.yml)']);
    const [item] = s.queue();
    assert.equal(item.class, 'default');
    assert.match(item.question, /Docs \(docs\.yml\)/);
    assert.match(item.question, /step 2 \(Repo: elsewhere\).*not checked/, 'a step of another repository is named as not checked');
    assert.ok(item.recommendation);
  } finally { s.cleanup(); }
});

test('a filter that matches a Scope path, or a workflow with no path filter, clears the CI finding', () => {
  const hit = setup(plan(step(1)));
  try {
    hit.workflow('src.yml', FILTERED(['src/**']));
    assert.deepEqual(openRun(hit.dir, hit.file).preflight.findings, []);
  } finally { hit.cleanup(); }
  const always = setup(plan(step(1)));
  try {
    always.workflow('docs.yml', FILTERED(['docs/**']));
    always.workflow('ci.yml', 'name: CI\n\non:\n  pull_request:\n  push:\n    branches: [master]\n\njobs: {}\n');
    assert.deepEqual(openRun(always.dir, always.file).preflight.findings, []);
  } finally { always.cleanup(); }
});

test('the workflow reader finds the triggers and their path filters', () => {
  assert.deepEqual(workflowTriggers('on: [push, pull_request]\n'), { name: null, triggers: [{ event: 'push', paths: null }, { event: 'pull_request', paths: null }] });
  assert.deepEqual(workflowTriggers('name: "N"\non:\n  schedule:\n    - cron: "0 0 * * *"\n  workflow_dispatch:\n'), { name: 'N', triggers: [] });
  assert.deepEqual(workflowTriggers(FILTERED(['a/**', 'b.md'])).triggers, [{ event: 'push', paths: ['a/**', 'b.md'] }, { event: 'pull_request', paths: ['a/**', 'b.md'] }]);
});

test('running the preflight again on the same run queues nothing twice', () => {
  const s = setup(plan(step(1, { scope: null })));
  try {
    s.claim('other#3', new Date(Date.now() + HOUR).toISOString());
    s.workflow('docs.yml', FILTERED(['docs/**']));
    openRun(s.dir, s.file);
    const first = s.queue();
    assert.equal(first.length, 2);
    const again = runPreflight(s.dir, s.file);
    assert.deepEqual(again.lines, [], 'a finding already queued is not reported again');
    assert.deepEqual(s.queue(), first);
  } finally { s.cleanup(); }
});

test('plan run prints one line per finding kind and stops for the owner on a blocking finding', () => {
  const s = setup(plan(step(1, { scope: null })));
  try {
    s.claim('other#3', new Date(Date.now() + HOUR).toISOString());
    const r = s.cli('plan', 'run', 'docs/plans/p.md');
    assert.equal((r.stderr.match(/^preflight: /gm) ?? []).length, 2, r.stderr);
    assert.match(r.stdout, /stop \(human-needed\): queue item pf-claim-live-\w+ blocks the run/, "a blocking item stops the run for its owner");
    const again = s.cli('plan', 'run');
    assert.doesNotMatch(again.stderr, /^preflight: /m);
    assert.equal(JSON.parse(s.cli('plan', 'queue', 'list', '--json').stdout).length, 2);
  } finally { s.cleanup(); }
});

test('a paths value the reader cannot read is no filter, and a multi-line flow list after on: is read', () => {
  const push = (text) => workflowTriggers(text).triggers;
  assert.deepEqual(push('on:\n  push:\n    paths: [\n      "a/**",\n      "b"\n    ]\n'), [{ event: 'push', paths: null }], 'a flow list over several lines');
  assert.deepEqual(push('on:\n  push:\n    paths: *p\n'), [{ event: 'push', paths: null }], 'an alias');
  assert.deepEqual(push('on:\n  push:\n    paths: &p\n      - docs/**\n'), [{ event: 'push', paths: null }], 'an anchor above a list');
  assert.deepEqual(push('on:\n  push:\n    paths:\n      - *one\n'), [{ event: 'push', paths: null }], 'an alias as a list item');
  assert.deepEqual(push('on:\n  push:\n    paths: |\n      docs/**\n'), [{ event: 'push', paths: null }], 'a block scalar');
  assert.deepEqual(push('on:\n  push:\n    paths:\n  pull_request:\n'), [{ event: 'push', paths: null }, { event: 'pull_request', paths: null }], 'an empty value');
  assert.deepEqual(push('on: [\n  push,\n  pull_request\n]\njobs: {}\n'), [{ event: 'push', paths: null }, { event: 'pull_request', paths: null }], 'on: as a flow list over several lines');
  const s = setup(plan(step(1)));
  try {
    s.workflow('docs.yml', 'name: Docs\non:\n  push:\n    paths: [\n      "docs/**"\n    ]\n');
    assert.deepEqual(openRun(s.dir, s.file).preflight.findings, [], 'an unread filter is read as "CI runs"');
  } finally { s.cleanup(); }
});

test('with many workflows the queued CI question still carries its fix', () => {
  const s = setup(plan(step(1)));
  try {
    for (let i = 0; i < 14; i++) s.workflow(`docs-${String(i).padStart(2, '0')}.yml`, FILTERED(['docs/**']).replace('name: Docs', `name: Documentation workflow number ${i}`));
    const { preflight } = openRun(s.dir, s.file);
    assert.deepEqual(kinds(preflight), ['ci-miss']);
    assert.equal(preflight.findings[0].workflows.length, 14, 'the finding keeps every workflow');
    const [item] = s.queue();
    assert.match(item.question, /Fix: add the paths to a workflow's filter/);
    assert.match(item.question, /and \d+ more/);
  } finally { s.cleanup(); }
});
