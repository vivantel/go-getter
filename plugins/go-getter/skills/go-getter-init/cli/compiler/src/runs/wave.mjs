// `plan brief <step>` and `plan wave`: the delegation brief and the waves of a plan, computed from the plan file and the router so the
// parent does not write them by hand. Both are pure over the plan text and the routing answers: the same bytes in give the same bytes
// out (plan order decides every tie; no time, no absolute path). A field the plan does not have is `not named`, never guessed.
import { effectiveScope } from '../plan.mjs';
import { scopesOverlap } from '../work/scope.mjs';
import { routingInputs, chooseRoute } from '../routing/policy.mjs';

export const BUDGET_CALLS = 40;
export const SEPARATOR = '--- tail: what follows differs per step ---';
const NOT_NAMED = 'not named';
const OPEN = (s) => !['done', 'moved'].includes(s.state);

// The fields of a step's `Run:` line (`Run: Wave D · Cluster: x · Owns: the Scope paths · Executor: implementer · Review: 10`).
export function runFields(step) {
  const out = {};
  for (const segment of String(step.fields?.Run ?? '').split(/\s+·\s+/)) {
    const kv = /^([A-Z][\w-]*):\s*(.+)$/.exec(segment.trim());
    const wave = /^Wave\s+(\S+)$/.exec(segment.trim());
    if (kv) out[kv[1]] = kv[2];
    else if (wave) out.Wave = wave[1];
  }
  return out;
}

// The paths a step may write, as its plan names them: `Owns` when it lists paths, else the declared `Scope`, else `Files`.
function ownOf(step) {
  const owns = runFields(step).Owns ?? step.fields?.Owns;
  if (owns && !/^the scope paths?$/i.test(owns)) return owns;
  const paths = step.scope?.length ? step.scope : String(step.fields?.Files ?? '').split(/\s*,\s*/).filter(Boolean);
  return paths.length ? paths.join(', ') : NOT_NAMED;
}

// The brief of delegation.md ("Brief") for one step. `rel` is the plan's path from its repository root. The head holds nothing of the
// step (no id, no goal), so it is byte-identical for every step of a cluster and of the plan; the tail is the step's own.
export function stepDelegation(step, rel) {
  const f = step.fields ?? {};
  const head = [
    `Read: the run-plan skill's delegation.md in full (Conduct, Handoff, Resources and Cleanup bind you); the instruction file of the repo you work in; ${rel}.`,
    `Budget: ${BUDGET_CALLS} tool calls.`,
    'Stop-if: an owner-only decision, an irreversible or outward action, a guardrail or hook denial, a fix needing a file outside Own, no repro for a bug.',
    'Return: the handoff in the delegation.md format, at most 12 lines of `field: value`.',
  ].join('\n');
  const check = step.check ? `\`${step.check}\`` : null;
  const doneWhen = [check ? `${check} exits 0` : null, step.doneWhen ?? null].filter(Boolean).join('; ');
  const tail = [
    `Goal: step ${step.id} of ${rel} (${step.title}): ${f.Do ?? NOT_NAMED}`,
    `Repo: ${f.Repo ?? NOT_NAMED}`,
    `Done-when: ${doneWhen || NOT_NAMED}`,
    `Own: ${ownOf(step)}`,
    `Known: ${f.Context ?? NOT_NAMED}`,
    `Checks: ${check ?? NOT_NAMED}`,
    ...(f.Limits ? [`Limits: ${f.Limits}`] : []),
  ].join('\n');
  return { head, tail };
}

export const formatDelegation = ({ head, tail }) => `${head}\n${SEPARATOR}\n${tail}`;

// The delegation model of a task class, as `go-getter route --class <class>` answers it with no host named; null when cost routing is
// not adopted or the router sends the class to a person. Reads only: no telemetry record is written.
export function routerOf(project) {
  const inputs = routingInputs(project, undefined);
  if (!inputs) return () => null;
  const ttl = inputs.policy.cacheTtl?.subagent ?? '5m';
  return (taskClass) => chooseRoute({ ...inputs, taskClass, capabilities: [], step: { sessionTokens: 0, cache: 'warm' }, ttl }).model ?? null;
}

const DOC = (p) => p.startsWith('docs/') || p.endsWith('.md');
// Inline or delegate, from facts of the plan only. A step is inline when its Effort is low and its Executor is the parent or the
// planner, or when it declares a Scope that holds only docs (every path under docs/ or ending in .md). A group is inline when every
// step in it is; else it is delegated.
const inlineStep = (step, executor) => (step.effort === 'low' && ['parent', 'planner'].includes(executor)) || (step.scope?.length > 0 && step.scope.every(DOC));

// The waves of the steps that are not done: [{ wave, groups: [{ group, cluster, executor, model, mode, warm, chain, steps }] }].
// - A step is in the earliest wave after all its `Needs` that are still open in this plan (a need that is done, or that names a unit
//   outside the plan, holds nothing back here).
// - Two steps whose scope overlaps (`scopesOverlap` over `effectiveScope`) never share a wave: the later one by plan order moves on.
// - A group is the steps of one wave with the same Cluster, executor and routed model; with no Cluster it is named `executor+model`.
// - Groups are ordered by the longest remaining dependency chain any of their steps starts, then by plan order.
// - warm: three or more delegated groups of one wave share executor and model (so one head, model, tool set and instruction file):
//   one warmer goes first (delegation.md "Fork or fresh"). An inline group is never warm.
export function planWaves(plan, { route = () => null } = {}) {
  const open = plan.steps.filter(OPEN);
  const index = new Map(open.map((s, i) => [s.id, i]));
  const needs = (s) => s.needs.filter((n) => index.has(n));
  const waveOf = new Map();
  const members = [];
  const left = [...open];
  while (left.length) {
    const i = left.findIndex((s) => needs(s).every((n) => waveOf.has(n)));
    if (i < 0) throw new Error(`steps ${left.map((s) => s.id).join(', ')} need each other`);
    const [step] = left.splice(i, 1);
    const scope = effectiveScope(step);
    let w = Math.max(0, ...needs(step).map((n) => waveOf.get(n) + 1));
    while ((members[w] ?? []).some((o) => scopesOverlap(effectiveScope(o), scope))) w++;
    waveOf.set(step.id, w);
    (members[w] ??= []).push(step);
  }
  const chains = new Map();
  const chain = (id) => {
    if (!chains.has(id)) chains.set(id, 1 + Math.max(0, ...open.filter((s) => needs(s).includes(id)).map((s) => chain(s.id))));
    return chains.get(id);
  };
  const models = new Map();
  const modelOf = (cls) => {
    if (!models.has(cls)) models.set(cls, route(cls) ?? null);
    return models.get(cls);
  };
  const waves = [];
  for (const steps of members) {
    if (!steps) continue;
    const groups = new Map();
    for (const step of [...steps].sort((a, b) => index.get(a.id) - index.get(b.id))) {
      const run = runFields(step);
      const cluster = run.Cluster ?? step.fields?.Cluster ?? null;
      const executor = run.Executor ?? step.fields?.Executor ?? null;
      const model = modelOf(step.class);
      const key = JSON.stringify([cluster, executor, model]);
      if (!groups.has(key)) groups.set(key, { group: cluster ?? `${executor ?? 'unnamed'}+${model ?? 'unrouted'}`, cluster, executor, model, mode: 'inline', warm: false, chain: 0, steps: [] });
      const g = groups.get(key);
      g.steps.push(step.id);
      g.chain = Math.max(g.chain, chain(step.id));
      if (!inlineStep(step, executor)) g.mode = 'delegate';
    }
    const list = [...groups.values()].sort((a, b) => b.chain - a.chain || index.get(a.steps[0]) - index.get(b.steps[0]));
    const head = (g) => JSON.stringify([g.executor, g.model]);
    for (const g of list) g.warm = g.mode === 'delegate' && list.filter((o) => o.mode === 'delegate' && head(o) === head(g)).length >= 3;
    waves.push({ wave: waves.length + 1, groups: list });
  }
  return waves;
}

export function formatWaves(waves) {
  if (!waves.length) return 'no step is left: every step is done';
  return waves
    .map((w) => [`Wave ${w.wave}`, ...w.groups.map((g) => `  ${g.group}: step${g.steps.length > 1 ? 's' : ''} ${g.steps.join(', ')}; executor ${g.executor ?? NOT_NAMED}; model ${g.model ?? 'unrouted'}; ${g.mode}${g.warm ? '; warm' : ''}`)].join('\n'))
    .join('\n');
}
