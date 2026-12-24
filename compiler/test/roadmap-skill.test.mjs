// The `roadmap` skill generates a parallel, routed plan: the skill carries each rule and names no host or host tool, and a sample plan
// written by those rules parses, starts with 2 or 3 parallel steps and holds the sections a cold session needs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_TERMS } from '../src/checks/neutral.mjs';
import { effectiveScope, nextSteps, parsePlan } from '../src/plan.mjs';
import { buildSheet } from '../src/runs/sheet.mjs';
import { deliveryHold, phaseOf } from '../src/runs/delivery.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const skillDir = path.join(root, 'src/skills/roadmap');
const skill = readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
const sampleFile = path.join(root, 'compiler/test/fixtures/plans/parallel-sample.md');
const sample = readFileSync(sampleFile, 'utf8');
const plan = parsePlan(sample, 'docs/plans/parallel-sample.md');
const firstWave = () => nextSteps(plan, Infinity).filter((s) => s.parallel);
const HOST_TOOLS = /\b(AskUserQuestion|ask_user|request_user_input|TodoWrite|TaskStop|Agent tool|subagent_type)\b/;

const RULES = {
  'the shared delegation rules are referenced': /\.\.\/\.\.\/shared\/delegation\.md/,
  'the dependency graph comes before the waves': /dependency graph first[\s\S]*wave/i,
  'the critical path comes from Needs': /critical path[^\n]*`Needs`/i,
  'the parallel mark is on the heading': /### 1\.2 Title — \[ \]‖/,
  'overlapping paths never share a wave': /owned paths overlap never share a wave[^\n]*(merge|order)/i,
  '3 agents by default, the project answer overrides': /at most 3 agents at once by default[^\n]*`max-concurrent`/i,
  'a wider wave splits, longest chain first': /sub-waves[^\n]*longest chain first/i,
  'the metadata line': /^Class: <class> · Effort: <level> · Needs: <[^>]+> · Check: /m,
  'the owner values the parser accepts': /`Owner:` is `human`, `agent` or `either`/,
  'extra owner conditions go in Scope': /condition[^\n]*`Scope`/i,
  'the Run line': /^Run: .*Cluster: .*Owns: .*Executor: <role>.*Review: /m,
  'the executor is the agent role of the step class': /planner[\s\S]*explorer[\s\S]*implementer[\s\S]*reviewer[\s\S]*tester/,
  'the plan names no model, routing picks it': /plan names no model/i,
  'a hook picks the model and a changed executor is handed off': /hook's routing wins[^\n]*handoff/i,
  'a general agent when the project has no roster': /no roster[^\n]*`general`/,
  'housekeeping: small or medium, low or medium': /status flips[^\n]*\| small or medium \| low or medium \|/,
  'CI fixes and specified tests: medium, high': /tests to a clear spec[^\n]*\| medium \| high \|/i,
  'trade-offs, flaky tests, merges, decision drafts: large': /flaky[^\n]*\| large \| medium or high \|/i,
  'cold review: strongest, high': /cold[^\n]*review[^\n]*\| the strongest[^\n]*\| high \|/i,
  'reviewers are fresh and read-only': /fresh and read-only/i,
  'owner questions become defaults with alternative and effect': /\*\*Default\*\*: [^\n]*Alternative: [^\n]*Effect: /,
  'blocking is only for what cannot proceed': /`blocking` only[^\n]*secret[^\n]*merge[^\n]*device/i,
  'one owner queue, long-lead first': /one "Owner queue"[^\n]*long-lead items first/i,
  'a reversible choice is never a stop': /reversible choice is never a stop/i,
  'the build venue is stated once': /build venue[^\n]*once[^\n]*(runner|local)/i,
  'no step assumes a forbidden build': /no step assumes a build[^\n]*forbid/i,
  'every non-docs change is reviewed': /every change outside docs gets a review step/i,
  'a large diff is reviewed in slices': /large diff[^\n]*3 reviewers[^\n]*disjoint slices[^\n]*cross-slice/i,
  'a hand-resolved merge is reviewed with two diffs': /hand-resolved merge[^\n]*squash diff[^\n]*`git show --cc`/i,
  'a cold-start State section': /State section[\s\S]*Last commit:[\s\S]*Open gaps:[\s\S]*Next:/,
  '`Accept` is one runnable command, run by work accept': /`Accept` is one runnable command in backticks[^\n]*`go-getter work accept` runs it[^\n]*`plan done` refuses the step until it passes/,
  'who needs an `Accept`, and what a step leaves out': /plan, a feature and a unit with children need an `Accept`[^\n]*left out[^\n]*`Done-when`/,
  'a step takes no `human:` or `meter:` acceptance': /does not run a `human:` or `meter:`[^\n]*never on a step/,
  'another worker runs the acceptance': /a worker who never held the unit unless `self-accept` is on/,
  'where a plan or feature `Accept` sits': /directly under its `#` or `##` heading[^\n]*`Id:`/,
  'the unit tree does not put `Accept` on every unit': /`Accept` where the unit needs one/,
  'the closing checks': /go-getter plan status <plan>[\s\S]*go-getter plan next --json <plan>[\s\S]*at most 3/,
};
for (const [name, re] of Object.entries(RULES)) test(`the skill states: ${name}`, () => assert.match(skill, re));

test('the skill names no host, no host tool and no deprecated or rejected form', () => {
  for (const re of HOST_TERMS) assert.doesNotMatch(skill, re);
  assert.doesNotMatch(skill, HOST_TOOLS);
  assert.doesNotMatch(skill, /\b(opus|sonnet|haiku|fable|gpt)\b/i, 'no model name');
  assert.doesNotMatch(skill, /person, agent or either/, 'the parser rejects person');
  assert.doesNotMatch(skill, /plan next(?! --json)/, 'plain plan next acts as plan run');
  assert.ok(existsSync(path.join(skillDir, '../../shared/delegation.md')), 'the reference resolves');
});

test('the sample plan parses', () => assert.deepEqual(plan.problems, []));

test('the first wave has 2 or 3 parallel steps with disjoint owned paths', () => {
  const wave = firstWave();
  assert.ok(wave.length >= 2 && wave.length <= 3, `${wave.length} parallel steps`);
  const paths = wave.flatMap((w) => effectiveScope(plan.steps.find((s) => s.id === w.id)));
  assert.ok(paths.length >= wave.length, 'each step names its paths');
  assert.equal(new Set(paths).size, paths.length, 'no path is owned twice');
});

test('every open step has Class, Effort, Needs, Check, Owner and a full Run line', () => {
  const open = plan.steps.filter((s) => s.state !== 'done' && s.state !== 'moved');
  assert.ok(open.length);
  for (const s of open) {
    for (const f of ['Class', 'Effort', 'Needs', 'Check', 'Owner', 'Run']) assert.ok(s.fields[f], `step ${s.id} has ${f}`);
    assert.match(s.fields.Run, /^Wave .+ · Cluster: .+ · Owns: .+ · Executor: (planner|explorer|implementer|reviewer|tester|human) · Review: .+/, `step ${s.id}`);
  }
});

test('one Owner queue, one State section, and the defaults reach the start sheet', () => {
  assert.equal(sample.match(/^#+ Owner queue\b/gm)?.length, 1);
  assert.equal(sample.match(/^## State\b/gm)?.length, 1);
  assert.match(sample.slice(sample.indexOf('## State')), /^Last commit: [\s\S]*^Open gaps: [\s\S]*^Next: /m);
  const { defaults } = buildSheet(root, sampleFile);
  assert.ok(defaults.length);
  for (const d of defaults) assert.match(d, /Alternative: .*Effect: /);
});

// Under `delivery: per-phase` the pull request opens only when its phase is done, so nothing in the review's phase may wait on it.
test('the sample plan does not wait on a pull request that its own phase holds back', () => {
  const phases = phaseOf(sample);
  const review = plan.steps.find((s) => s.class === 'review');
  assert.doesNotMatch(review.check, /gh pr/);
  const land = plan.steps.find((s) => s.owner === 'human');
  assert.notEqual(phases.get(land.id), phases.get(review.id));
  for (const id of review.needs) assert.equal(phases.get(id), phases.get(review.id), `${id} is reviewed in its own phase`);
  assert.match(sample, /`pr-only`/);
});

test('the sample plan names no model', () => assert.doesNotMatch(sample, /\b(claude|opus|sonnet|haiku|fable|gpt|gemini)\b|Model:/i));

// A run stops at the first unfinished step in file order, so a step may not stand before one it needs.
test('the sample plan is written in run order', () => {
  const seen = new Set();
  for (const step of plan.steps) {
    for (const need of step.needs) assert.ok(seen.has(need), `${step.id} stands before ${need}, which it needs`);
    seen.add(step.id);
  }
});

test('the skill states the run order, the landing conflict and the Data class of a review', () => {
  assert.match(skill, /Write steps in run order[^\n]*first unfinished step/);
  assert.match(skill, /plan's `pr-only` binds[^\n]*Owner queue/);
  assert.match(skill, /highest `Data:` of the steps it covers/);
});

test('with only the owner merge left, the pull request opens under the delivery the sample is written for', () => {
  const land = plan.steps.find((s) => s.owner === 'human');
  const done = sample.replace(/^(### (?!2\.3 ).*— )\[ \]/gm, '$1[x]');
  const run = { steps: plan.steps.map((s) => s.id), counters: {} };
  assert.equal(deliveryHold(done, run, 'per-phase').hold, false);
  assert.equal(deliveryHold(done, run, 'per-step').hold, false);
  assert.ok(land && deliveryHold(done, run, 'per-run').hold, 'per-run would hold it, so the skill writes no merge step there');
  assert.match(sample, /^`landing: pr-only`/m);
});

test('the skill states how delivery and review fit', () => {
  assert.match(skill, /`per-run`[^\n]*no `Owner: human` merge step/);
  assert.match(skill, /`per-step`[^\n]*reviewed before its own pull request/);
  assert.match(skill, /slice's paths in `Context`/);
});
