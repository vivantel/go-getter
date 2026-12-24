// Step 5 of akasha's docs/plans/run-plan-efficiency.md: `plan brief <step>` prints the delegation brief filled from the plan, as a head
// that is byte-identical across a cluster and a tail; `plan wave` gives the waves from `Needs` and non-overlapping `Scope`. Both give
// the same bytes for the same plan and the same routing answers. `stepBrief` names a declared `Scope`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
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
