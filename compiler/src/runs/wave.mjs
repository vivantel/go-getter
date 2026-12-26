// `plan brief <step>` and `plan wave`: the delegation brief and the waves of a plan, computed from the plan file and the router so the
// parent does not write them by hand. Both are pure over the plan text and the routing answers: the same bytes in give the same bytes
// out (plan order decides every tie; no absolute path; of the clock only the date, which decides a `Window:`). A field the plan does
// not have is `not named`, never guessed.
import { effectiveScope, openNeeds, splitRef, stemOf } from '../plan.mjs';
import { loadCapabilityTags, modelTags } from '../capability-tags.mjs';
import { runGate } from './next.mjs';
import { scopesOverlap } from '../work/scope.mjs';
import { routingInputs, chooseRoute } from '../routing/policy.mjs';
import { BUDGET_CALLS, SEPARATOR, briefHead } from './brief-format.mjs';

export { BUDGET_CALLS, SEPARATOR };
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

// The 1-based line ranges of the plan a worker needs, the step's section first: the parser keeps only a field's first line, and
// `Accept` and the plan's notes are in no other line of the tail. Notes are the text above the first `##`, every `##` section
// without a step, and the introduction of the step's own phase; the generated State section is none of them.
function planLines(text, step) {
  const lines = text.replace(/\n$/, '').split('\n');
  const sections = [{ from: 0, title: '', steps: [] }];
  lines.forEach((line, i) => {
    if (/^##\s/.test(line)) sections.push({ from: i, title: line.slice(2).trim(), steps: [] });
    else if (line.startsWith('### ')) sections.at(-1).steps.push(i);
  });
  const at = step.line - 1;
  let end = at + 1;
  while (end < lines.length && !/^(#{1,3}\s|---\s*$)/.test(lines[end])) end++;
  const notes = sections.flatMap((s, i) => {
    const to = sections[i + 1]?.from ?? lines.length;
    if (s.title === 'State' || (s.steps.length && !s.steps.includes(at) && i > 0)) return [];
    return [[s.from, s.steps[0] ?? to]];
  });
  return [[at, end], ...notes].filter(([a, b]) => b > a).map(([a, b]) => `${a + 1}-${b}`).join(', ');
}

// The brief of delegation.md ("Brief") for one step. `rel` is the plan's path from its repository root. The head holds nothing of the
// step (no id, no goal), so it is byte-identical for every step of a cluster and of the plan; the tail is the step's own.
export function stepDelegation(step, rel, text = null) {
  const f = step.fields ?? {};
  const head = briefHead(rel);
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
    ...(text === null ? [] : [`Plan: lines ${planLines(text, step)} (your step whole, then the plan's notes; a field above is its first line only)`]),
  ].join('\n');
  return { head, tail };
}

export const formatDelegation = ({ head, tail }) => `${head}\n${SEPARATOR}\n${tail}`;

// The delegation model of a step's task class, data class and capability tags, as `go-getter route --class <class> [--data-class <c>]
// [--capabilities <tags>]` answers it with no host named; null when cost routing is not adopted, and `{ human: <reason> }` when the
// router sends the step to a person (no model is eligible for its data class or tags, or none of them reaches the class's start tier). Reads only: no telemetry record is written.
// A review step is named the model of the depth known before there is a diff: deep with `Data:`, else standard. A diff large enough
// to be deep shows only in `plan review-packet`, whose depth then decides.
export function routerOf(project, inputs = routingInputs(project, undefined)) {
  if (!inputs) return () => null;
  const ttl = inputs.policy.cacheTtl?.subagent ?? '5m';
  const vocab = loadCapabilityTags(project);
  return (taskClass, { data = null, capabilities = [] } = {}) => {
    const r = chooseRoute({ ...inputs, taskClass, ...(data ? { dataClass: data } : {}), capabilities: modelTags(capabilities, vocab), depth: data ? 'deep' : 'standard', step: { sessionTokens: 0, cache: 'warm' }, ttl });
    if (r.action === 'human') return { human: r.reason };
    // Routing is adopted, so a class with no model is not "unrouted": models are eligible for the data class and none reaches the class's start tier.
    return r.model ?? { human: `no eligible model reaches the start tier of class "${taskClass}"` };
  };
}

const DOC = (p) => p.startsWith('docs/') || p.endsWith('.md');
// Inline or delegate, from facts of the plan only. A step is inline when its Effort is low and its Executor is the parent or the
// planner, or when it declares a Scope that holds only docs (every path under docs/ or ending in .md). A group is inline when every
// step in it is; else it is delegated.
const inlineStep = (step, executor) => (step.effort === 'low' && ['parent', 'planner'].includes(executor)) || (step.scope?.length > 0 && step.scope.every(DOC));

// The waves of the steps that are not done and not held, and the held steps with the reason:
// { waves: [{ wave, groups: [{ group, cluster, executor, model, data, capabilities, mode, warm, chain, steps }] }], held: [{ step, code, reason }] }.
// - A step is held, and in no wave, when a run would stop on it (`runGate`: `Human:`, `Owner: human`, a `Window:` ahead, blocked, a
//   plan-class step, red outside the diff, out of fix attempts), when `run` (the active run on this plan) does not hold it in its
//   range or skipped it, when a `Needs` on another plan is not done in `external` (`unitStates`) or one of this plan is moved (`plan
//   run` counts a moved need as not done), when the router sends it to a person (`route` answers `{ human: <reason> }`), or when it
//   needs a held step.
// - A step is in the earliest wave after all its `Needs` that are still open in this plan, named bare or as `<stem>#<id>`.
// - Two steps whose scope overlaps (`scopesOverlap` over `effectiveScope`) never share a wave: the later one by plan order moves on.
// - The model is routed by the step's Class, `Data` and `Needs-capability`. A group is the steps of one wave with the same Cluster,
//   executor, routed model, data class and capability tags; with no Cluster it is named `executor+model`, then `+data` when declared.
// - Groups are ordered by the longest remaining dependency chain any of their steps starts, then by plan order.
// - warm: three or more delegated groups of one wave share executor and model (so one head, model, tool set and instruction file):
//   one warmer goes first (delegation.md "Fork or fresh"). An inline group is never warm.
export function planSchedule(plan, { route = () => null, external = new Map(), run = null, now = new Date() } = {}) {
  const stem = stemOf(plan.file);
  const ids = new Set(plan.steps.map((s) => s.id));
  const localId = (n) => {
    const r = splitRef(n);
    return r && (!r.stem || r.stem === stem) && ids.has(r.id) ? r.id : null;
  };
  const all = plan.steps.filter(OPEN);
  const scheduled = new Set(all.map((s) => s.id));
  const why = new Map();
  const models = new Map();
  const capsOf = (step) => [...(step.needsCapability ?? [])].sort();
  // The router's answer for a step: a model name, null (routing is not adopted) or { human: reason }.
  const routeOf = (step) => {
    const key = JSON.stringify([step.class, step.data ?? null, capsOf(step)]);
    if (!models.has(key)) models.set(key, route(step.class, { data: step.data ?? null, capabilities: capsOf(step) }) ?? null);
    return models.get(key);
  };
  const modelOf = (step) => (typeof routeOf(step) === 'string' ? routeOf(step) : null);
  for (const s of all) {
    // The needs no wave of this call can close: one of another plan, or one of this plan that is moved (not done, and in no wave).
    const foreign = () => openNeeds(plan, s, external).filter((n) => !scheduled.has(localId(n)));
    if (run && !run.steps.includes(s.id)) why.set(s.id, { code: 'out-of-range', reason: `step ${s.id} is outside the range of the active run (through step ${run.through})` });
    else if (run?.counters?.skipped?.[s.id]) why.set(s.id, { code: 'skipped', reason: `step ${s.id} was skipped by the run: it needs ${run.counters.skipped[s.id]}, which is not on the start sheet` });
    else if (runGate(s, run, now)) why.set(s.id, runGate(s, run, now));
    else if (foreign().length) why.set(s.id, { code: 'needs-open', reason: `step ${s.id} needs ${foreign().join(', ')}, which is not done` });
    else if (routeOf(s)?.human) why.set(s.id, { code: 'human-needed', reason: `step ${s.id} goes to a person: ${routeOf(s).human}` });
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of all) {
      const on = why.has(s.id) ? [] : s.needs.map(localId).filter((n) => n && why.has(n));
      if (!on.length) continue;
      why.set(s.id, { code: 'needs-open', reason: `step ${s.id} needs ${on.join(', ')}, which is held` });
      grew = true;
    }
  }
  const held = all.filter((s) => why.has(s.id)).map((s) => ({ step: s.id, ...why.get(s.id) }));
  const open = all.filter((s) => !why.has(s.id));
  const index = new Map(open.map((s, i) => [s.id, i]));
  const needs = (s) => s.needs.map(localId).filter((n) => n && index.has(n));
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
  const waves = [];
  for (const steps of members) {
    if (!steps) continue;
    const groups = new Map();
    for (const step of [...steps].sort((a, b) => index.get(a.id) - index.get(b.id))) {
      const run = runFields(step);
      const cluster = run.Cluster ?? step.fields?.Cluster ?? null;
      const executor = run.Executor ?? step.fields?.Executor ?? null;
      const model = modelOf(step);
      const data = step.data ?? null;
      const capabilities = capsOf(step);
      const key = JSON.stringify([cluster, executor, model, data, capabilities]);
      if (!groups.has(key)) groups.set(key, { group: cluster ?? `${executor ?? 'unnamed'}+${model ?? 'unrouted'}${data ? `+${data}` : ''}`, cluster, executor, model, data, capabilities, mode: 'inline', warm: false, chain: 0, steps: [] });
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
  return { waves, held };
}

export const planWaves = (plan, options) => planSchedule(plan, options).waves;

export function formatWaves(waves, held = []) {
  const heldLines = held.length ? ['Held', ...held.map((h) => `  step ${h.step}: ${h.reason} (${h.code})`)] : [];
  if (!waves.length && !held.length) return 'no step is left: every step is done';
  return [
    ...(waves.length ? [] : ['no step can start now']),
    ...waves.map((w) => [`Wave ${w.wave}`, ...w.groups.map((g) => `  ${g.group}: step${g.steps.length > 1 ? 's' : ''} ${g.steps.join(', ')}; executor ${g.executor ?? NOT_NAMED}; model ${g.model ?? 'unrouted'}; ${g.data ? `data ${g.data}; ` : ''}${g.mode}${g.warm ? '; warm' : ''}`)].join('\n')),
    ...heldLines,
  ].join('\n');
}
