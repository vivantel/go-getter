// Step 5 of akasha's docs/plans/run-plan-efficiency.md: `plan brief <step>` prints the delegation brief filled from the plan, as a head
// that is byte-identical across a cluster and a tail; `plan wave` gives the waves from `Needs` and non-overlapping `Scope`. Both give
// the same bytes for the same plan and the same routing answers. `stepBrief` names a declared `Scope`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { readPlan } from '../src/plan.mjs';
import { stepBrief } from '../src/runs/next.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const REL = 'docs/plans/p.md';
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const run = (n, cluster, executor = 'implementer') => `Run: Wave ${n} · Cluster: ${cluster} · Owns: the Scope paths · Executor: ${executor} · Review: 10`;

const PLAN = `# P — plan

**Goal**: g.

### 1 Done already — [x]
Class: implement · Effort: low · Needs: none · Check: \`true\`
Scope: src/z.mjs
${run('A', 'alpha')}
Do: z.
Done-when: z.

### 2 Scope only — [ ]
Repo: r
Class: implement · Effort: high · Needs: 1 · Check: \`node --test test/a.test.mjs\`
Scope: src/a.mjs, test/a.test.mjs
${run('B', 'alpha')}
Context: a reads one field only.
Do: change a.
Done-when: the Check passes for a.

### 3 Same cluster, same file — [ ]
Repo: r
Class: implement · Effort: medium · Needs: none · Check: \`node --test test/b.test.mjs\`
Scope: src/a.mjs, src/b.mjs
${run('C', 'alpha')}
Do: change b.
Done-when: the Check passes for b.

### 4 Chain head — [ ]
Class: implement · Effort: medium · Needs: none · Check: \`true\`
Scope: src/c.mjs
${run('B', 'gamma')}
Do: c.
Done-when: c.

### 5 Chain middle — [ ]
Class: implement · Effort: medium · Needs: 4 · Check: \`true\`
Scope: src/d.mjs
${run('C', 'gamma')}
Do: d.
Done-when: d.

### 6 Chain end — [ ]
Class: implement · Effort: medium · Needs: 5 · Check: \`true\`
Scope: src/e.mjs
${run('D', 'gamma')}
Limits: 2 GB of free memory, 1 heavy task at once.
Do: e.

### 7 Notes — [ ]
Class: implement · Effort: low · Needs: none
Scope: docs/notes.md
Run: Wave B · Executor: planner
Do: write the notes.
`;

const three = (n) => `# W — plan

${Array.from({ length: n }, (_, i) => `### ${i + 1} Part ${i + 1} — [ ]
Class: implement · Effort: medium · Needs: none · Check: \`true\`
Scope: src/part${i + 1}.mjs
${run('A', `c${i + 1}`)}
Do: part ${i + 1}.
Done-when: done.
`).join('\n')}`;

function project(text = PLAN) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-brief-wave-')));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
  writeFileSync(path.join(dir, REL), text);
  return dir;
}
const go = (cwd, ...args) => spawnSync(process.execPath, [cli, 'plan', ...args], { cwd, encoding: 'utf8' });
const ok = (cwd, ...args) => {
  const r = go(cwd, ...args);
  assert.equal(r.status, 0, `plan ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const waves = (cwd) => JSON.parse(ok(cwd, 'wave', REL, '--json')).waves;
const shape = (ws) => ws.map((w) => w.groups.map((g) => `${g.group}:${g.steps.join(',')}`));

test('stepBrief names the paths of a declared Scope when the step has no Files', () => {
  const dir = project();
  const file = path.join(dir, REL);
  const brief = stepBrief(file, readPlan(file).steps.find((s) => s.id === '2'));
  assert.match(brief, /^Files: src\/a\.mjs, test\/a\.test\.mjs$/m);
  assert.doesNotMatch(brief, /not named/);
});

test('plan brief fills the tail from the step: the Scope paths as Own, Context as Known, the Check', () => {
  const dir = project();
  const { head, tail } = JSON.parse(ok(dir, 'brief', '2', REL, '--json'));
  assert.match(tail, /^Own: src\/a\.mjs, test\/a\.test\.mjs$/m);
  assert.match(tail, /^Goal: .*Scope only.*change a\.$/m);
  assert.match(tail, /^Done-when: `node --test test\/a\.test\.mjs` exits 0; the Check passes for a\.$/m);
  assert.match(tail, /^Known: a reads one field only\.$/m);
  assert.match(tail, /^Checks: `node --test test\/a\.test\.mjs`$/m);
  assert.doesNotMatch(tail, /^Limits:/m);
  assert.match(head, /^Read: /);
  assert.match(head, /^Budget: 40 tool calls\.$/m);
  assert.match(head, /^Stop-if: /m);
  assert.match(head, /^Return: /m);
});

test('the head is byte-identical for two steps of one cluster, holds nothing of the step, and the tails differ', () => {
  const dir = project();
  const a = JSON.parse(ok(dir, 'brief', '2', REL, '--json'));
  const b = JSON.parse(ok(dir, 'brief', '3', REL, '--json'));
  assert.equal(a.head, b.head);
  assert.notEqual(a.tail, b.tail);
  assert.doesNotMatch(a.head, /Scope only|change a|src\/a\.mjs/);
  const text = ok(dir, 'brief', '2', REL);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^-{3,}.*tail/.test(l));
  assert.ok(at > 0, 'a separator line stands between head and tail');
  assert.equal(lines.slice(0, at).join('\n'), a.head);
  assert.equal(lines.slice(at + 1).join('\n').trimEnd(), a.tail);
});

test('a field the plan does not have is printed as not named; Limits only when declared', () => {
  const dir = project();
  const notes = JSON.parse(ok(dir, 'brief', '7', REL, '--json')).tail;
  assert.match(notes, /^Known: not named$/m);
  assert.match(notes, /^Done-when: not named$/m);
  assert.match(notes, /^Checks: not named$/m);
  assert.match(notes, /^Own: docs\/notes\.md$/m);
  assert.doesNotMatch(notes, /^Limits:/m);
  assert.match(JSON.parse(ok(dir, 'brief', '6', REL, '--json')).tail, /^Limits: 2 GB of free memory, 1 heavy task at once\.$/m);
  const none = go(dir, 'brief', '99', REL);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no step 99/);
});

test('waves follow Needs, split overlapping Scope, leave done steps out and put the longest chain first', () => {
  const ws = waves(project());
  assert.deepEqual(ws.map((w) => w.wave), [1, 2, 3]);
  // 3 shares src/a.mjs with 2, so it moves to wave 2; 5 needs 4 and 6 needs 5; 1 is done and absent.
  // In wave 1 gamma (4 -> 5 -> 6) is on the longest remaining chain, so it comes before alpha, which is earlier in the plan.
  assert.deepEqual(shape(ws), [['gamma:4', 'alpha:2', 'planner+unrouted:7'], ['gamma:5', 'alpha:3'], ['gamma:6']]);
  assert.ok(!JSON.stringify(ws).includes('"1"'), 'the done step is left out');
});

test('a group reports executor, model and mode; an unrouted project gives model null', () => {
  const [first] = waves(project());
  const gamma = first.groups[0];
  assert.deepEqual({ cluster: gamma.cluster, executor: gamma.executor, model: gamma.model, mode: gamma.mode, warm: gamma.warm }, { cluster: 'gamma', executor: 'implementer', model: null, mode: 'delegate', warm: false });
  const notes = first.groups[2];
  assert.deepEqual({ cluster: notes.cluster, executor: notes.executor, mode: notes.mode, warm: notes.warm }, { cluster: null, executor: 'planner', mode: 'inline', warm: false });
});

test('warm is true with three delegate groups in one wave and false with two', () => {
  const g3 = waves(project(three(3)))[0].groups;
  assert.deepEqual(g3.map((g) => [g.mode, g.warm]), [['delegate', true], ['delegate', true], ['delegate', true]]);
  const g2 = waves(project(three(2)))[0].groups;
  assert.deepEqual(g2.map((g) => [g.mode, g.warm]), [['delegate', false], ['delegate', false]]);
});

test('the routed model of a class names the group when no Cluster is declared', async () => {
  const { planWaves } = await import('../src/runs/wave.mjs');
  const dir = project();
  const plan = readPlan(path.join(dir, REL));
  const asked = [];
  const ws = planWaves(plan, { route: (cls) => (asked.push(cls), 'm-small') });
  assert.equal(ws[0].groups[2].group, 'planner+m-small');
  assert.equal(ws[0].groups[0].model, 'm-small');
  assert.ok(asked.every((c) => c === 'implement'));
});

test('the same plan gives the same bytes twice, with no absolute path, for both commands', () => {
  const dir = project();
  for (const args of [['brief', '2', REL], ['brief', '2', REL, '--json'], ['wave', REL], ['wave', REL, '--json']]) {
    const one = ok(dir, ...args);
    const two = ok(dir, ...args);
    assert.equal(one, two, `plan ${args.join(' ')}`);
    assert.ok(one.length > 0);
    assert.ok(!one.includes(dir), `plan ${args.join(' ')} prints no absolute path`);
    assert.doesNotMatch(one, /\d{4}-\d{2}-\d{2}T/);
  }
  // The same plan in another directory gives the same bytes too.
  const other = project();
  assert.equal(ok(dir, 'wave', REL, '--json'), ok(other, 'wave', REL, '--json'));
  assert.equal(ok(dir, 'brief', '3', REL), ok(other, 'brief', '3', REL));
  assert.match(ok(dir, 'wave', REL), /^Wave 1\n {2}gamma: steps? 4; executor implementer; model unrouted; delegate$/m);
});

// Review round 1: `Needs` in the `<stem>#<id>` form, routing by Data and Needs-capability, plans that do not parse, and gated steps.
const st = (id, meta, extra = '', marker = ' ') => `### ${id} S${id} — [${marker}]\nClass: implement · Effort: medium · ${meta} · Check: \`true\`\nScope: src/s${id}.mjs\n${extra}Do: x.\nDone-when: x.\n`;
const P = (...steps) => `# P — plan\n\n${steps.join('\n')}`;

test('a Needs in the <stem>#<id> form of this file orders the waves; an open need of another plan holds the step', () => {
  const dir = project(P(st(1, 'Needs: none'), st(2, 'Needs: p#1'), st(3, 'Needs: other#1'), st(4, 'Needs: other#2')));
  writeFileSync(path.join(dir, 'docs/plans/other.md'), P(st(1, 'Needs: none'), st(2, 'Needs: none', '', 'x')));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]); // the other plans are found from the repository root
  const out = JSON.parse(ok(dir, 'wave', REL, '--json'));
  assert.deepEqual(out.waves.map((w) => w.groups.flatMap((g) => g.steps)), [['1', '4'], ['2']], '2 comes after the step it needs; 4 needs a done step of another plan');
  assert.deepEqual(out.held.map((h) => [h.step, h.code]), [['3', 'needs-open']]);
  assert.match(out.held[0].reason, /other#1/);
});

test('the model is routed by Class, Data and Needs-capability, and steps that differ in them are not one group', async () => {
  const { planWaves } = await import('../src/runs/wave.mjs');
  const dir = project(P(st(1, 'Needs: none'), st(2, 'Data: restricted · Needs: none'), st(3, 'Needs: none · Needs-capability: vision'), st(4, 'Data: restricted · Needs: none')));
  const asked = [];
  const ws = planWaves(readPlan(path.join(dir, REL)), { route: (cls, o) => (asked.push([cls, o.data, o.capabilities]), 'm') });
  assert.deepEqual(asked, [['implement', null, []], ['implement', 'restricted', []], ['implement', null, ['vision']]], 'one question per class, data class and capability set');
  assert.deepEqual(ws[0].groups.map((g) => [g.steps, g.data, g.capabilities]), [[['1'], null, []], [['2', '4'], 'restricted', []], [['3'], null, ['vision']]]);
});

test('a plan that does not parse is refused by brief and wave', () => {
  const dir = project(P(st(1, 'Needs: none'), st(1, 'Needs: none')));
  for (const args of [['wave', REL], ['wave', REL, '--json'], ['brief', '1', REL]]) {
    const r = go(dir, ...args);
    assert.equal(r.status, 1, `plan ${args.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /does not parse: .*used twice/);
  }
});

test('gated steps are held with the reason and are never in a wave', async () => {
  const text = P(st(1, 'Needs: none · Human: sign the contract'), st(2, 'Needs: none · Owner: human'), st(3, 'Needs: none · Window: 2999-01-01'), st(4, 'Needs: none', '', '!'),
    st(5, 'Needs: none').replace('Class: implement', 'Class: plan'), st(6, 'Needs: 1'), st(7, 'Needs: 6'), st(8, 'Needs: none'), st(9, 'Needs: none'));
  const dir = project(text);
  const out = JSON.parse(ok(dir, 'wave', REL, '--json'));
  assert.deepEqual(out.waves.map((w) => w.groups.flatMap((g) => g.steps)), [['8', '9']]);
  assert.deepEqual(out.held.map((h) => [h.step, h.code]), [['1', 'human-needed'], ['2', 'human-needed'], ['3', 'window'], ['4', 'human-needed'], ['5', 'human-needed'], ['6', 'needs-open'], ['7', 'needs-open']]);
  assert.match(out.held[0].reason, /sign the contract/);
  assert.match(out.held[5].reason, /needs 1, which is held/);
  assert.ok(out.waves.every((w) => w.groups.every((g) => ['inline', 'delegate'].includes(g.mode))));
  assert.match(ok(dir, 'wave', REL), /\nHeld\n {2}step 1: .*sign the contract/);
  assert.equal(ok(dir, 'wave', REL, '--json'), ok(dir, 'wave', REL, '--json'), 'the same bytes twice');
  // An active run on the plan narrows the waves to its range.
  const { planSchedule } = await import('../src/runs/wave.mjs');
  const ranged = planSchedule(readPlan(path.join(dir, REL)), { run: { steps: ['1', '8'], through: '8' } });
  assert.deepEqual(ranged.waves.map((w) => w.groups.flatMap((g) => g.steps)), [['8']]);
  assert.deepEqual(ranged.held.find((h) => h.step === '9').code, 'out-of-range');
});

test('a step that needs a moved step of this plan is held, as plan run stops on it', () => {
  const dir = project(P(st(1, 'Needs: none', '', '>'), st(2, 'Needs: 1'), st(3, 'Needs: 2'), st(4, 'Needs: none')));
  const out = JSON.parse(ok(dir, 'wave', REL, '--json'));
  assert.deepEqual(out.waves.map((w) => w.groups.flatMap((g) => g.steps)), [['4']]);
  assert.deepEqual(out.held.map((h) => [h.step, h.code]), [['2', 'needs-open'], ['3', 'needs-open']]);
  assert.match(out.held[0].reason, /needs 1, which is not done/);
});

test('wave.mjs, agents.mjs, next.mjs and delegate.mjs each load first in a fresh process', async () => {
  const { pathToFileURL } = await import('node:url');
  for (const m of ['runs/wave.mjs', 'agents.mjs', 'runs/next.mjs', 'routing/delegate.mjs']) {
    const url = pathToFileURL(path.resolve(path.dirname(cli), '..', 'src', m)).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${m}: ${r.stderr.split('\n').find((l) => /Error/.test(l))}`);
  }
});

test('a step the router sends to a person is held and never delegated; the text form shows a group\'s data class', async () => {
  const { planSchedule, formatWaves } = await import('../src/runs/wave.mjs');
  const dir = project(P(st(1, 'Needs: none'), st(2, 'Needs: none · Needs-capability: vision'), st(3, 'Needs: 2'), st(4, 'Data: restricted · Needs: none')));
  const route = (cls, o) => (o.capabilities.length ? { human: 'no eligible model for data class "internal" with vision' } : 'm');
  const s = planSchedule(readPlan(path.join(dir, REL)), { route });
  assert.deepEqual(s.waves.map((w) => w.groups.flatMap((g) => g.steps)), [['1', '4']]);
  assert.deepEqual(s.held.map((h) => [h.step, h.code]), [['2', 'human-needed'], ['3', 'needs-open']]);
  assert.match(s.held[0].reason, /step 2 goes to a person: no eligible model for data class "internal" with vision/);
  assert.ok(s.waves[0].groups.every((g) => g.model === 'm'));
  const text = formatWaves(s.waves, s.held);
  assert.match(text, /step 4; executor [^;]+; model m; data restricted; /);
  assert.doesNotMatch(text.split('\n').find((l) => /step 1;/.test(l)), /data/);
});

test('the model named for a review step is that of a standard review, or of a deep one with Data', async () => {
  const { routerOf } = await import('../src/runs/wave.mjs');
  const dir = project(P(st(1, 'Needs: none')));
  const price = { input: 1, cache_write_5m: 1.25, cache_write_1h: 2, cache_read: 0.1, output: 5 };
  const models = [{ id: 'medium-1', provider: 'p', ...price }, { id: 'large-1', provider: 'p', ...price }];
  const route = routerOf(dir, { policy: { classes: {}, startTiers: { review: 'large' }, efforts: {}, maxEscalations: 2, cacheTtl: {} }, models, tiers: { medium: ['medium-1'], large: ['large-1'] }, hostProviders: null, registry: { providers: [{ id: 'p' }] }, dataClass: 'public' });
  assert.equal(route('review'), 'medium-1');
  assert.equal(route('review', { data: 'public' }), 'large-1');
});

test('with routing adopted, a class whose start tier no eligible model reaches goes to a person, never out as unrouted', async () => {
  const { routerOf, planSchedule, formatWaves } = await import('../src/runs/wave.mjs');
  const dir = project(P(st(1, 'Needs: none')));
  const small = { id: 'small-1', provider: 'p', input: 1, cache_write_5m: 1.25, cache_write_1h: 2, cache_read: 0.1, output: 5 };
  const inputs = (start) => ({ policy: { classes: {}, startTiers: { implement: start }, efforts: {}, maxEscalations: 2, cacheTtl: {} }, models: [small], tiers: { small: ['small-1'] }, hostProviders: null, registry: { providers: [{ id: 'p' }] }, dataClass: 'public' });
  assert.equal(routerOf(dir, inputs('small'))('implement'), 'small-1', 'a model at the start tier is the answer');
  const route = routerOf(dir, inputs('large'));
  assert.deepEqual(route('implement'), { human: 'no eligible model reaches the start tier of class "implement"' });
  const s = planSchedule(readPlan(path.join(dir, REL)), { route });
  assert.deepEqual(s.waves, []);
  assert.deepEqual(s.held.map((h) => [h.step, h.code]), [['1', 'human-needed']]);
  assert.doesNotMatch(formatWaves(s.waves, s.held), /unrouted/);
  assert.equal(routerOf(dir, null)('implement'), null, 'not adopted: no model, and no person either');
});

test('the tail points at the plan lines of the whole step and the notes, never at another step or State', async () => {
  const { stepDelegation } = await import('../src/runs/wave.mjs');
  const text = `# P — plan\nnote for all\n\n## Phase 1\nintro one\n\n${st(1, 'Needs: none')}\n## Phase 2\nintro two\n\n${st(2, 'Needs: 1', 'Accept: a\n  continued\n')}\n## Rules\nkeep\n\n## State\nDone: none\n`;
  const dir = project(text);
  const step = readPlan(path.join(dir, REL)).steps.find((s) => s.id === '2');
  const line = /^Plan: lines ([\d, -]+)/m.exec(stepDelegation(step, REL, text).tail)[1];
  const lines = text.split('\n');
  const shown = line.split(', ').flatMap((r) => { const [a, b] = r.split('-').map(Number); return lines.slice(a - 1, b); }).join('\n');
  for (const want of ['note for all', '### 2 S2', '  continued', 'intro two', 'keep']) assert.ok(shown.includes(want), `${want} is missing`);
  for (const not of ['### 1 S1', 'intro one', 'Done: none']) assert.ok(!shown.includes(not), `${not} is shown`);
  assert.doesNotMatch(stepDelegation(step, REL).tail, /^Plan:/m);
});
