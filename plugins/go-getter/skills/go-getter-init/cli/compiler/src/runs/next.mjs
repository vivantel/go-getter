// What an autonomous run does next (decision 0130 items 6-8): the next step of its range, or the reason to stop and hand over.
// A stop is never skipped: the first step of the range that is not done decides, so a human-needed step blocks what follows it.
// Decision 0156: beyond that first step, `steps` also lists later pending steps for the free agent slots, never two whose
// scope (`Scope`, else the files the `Do` text names) overlaps, by the rule of `work/next.mjs`, and never one whose `Needs` are not done.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { readPlan, unapprovedReason, filesOf, openNeeds, unitStates, effectiveScope, stepGate } from '../plan.mjs';
import { readLog } from '../telemetry/record.mjs';
import { COVERAGES } from '../telemetry/schema.mjs';
import { activeRun, noteStop, noteContinue } from './record.mjs';
import { phaseOf } from './delivery.mjs';
import { runParams, contextTokensLimit } from './params.mjs';
import { contextSize } from '../routing/delegate.mjs';
import { openBlocking, itemsOf } from './queue.mjs';
import { recordPlanStop } from './plan-stop.mjs';
import { overlapsAny } from '../work/next.mjs';
import { listWorktrees, worktreeConfig } from '../worktree.mjs';

export { STOP_CLASSES, STOP_VERDICTS, classOf } from './stop-classes.mjs';
import { classOf } from './stop-classes.mjs';

export const MAX_ATTEMPTS = 2;

// Dollars spent since the run started, from the telemetry metadata log (records carry `cost`).
// The coverage notes of the spend records of a run (see COVERAGES), in a fixed order.
export function spendCoverageOf(project, run) {
  const since = Date.parse(run.startedAt);
  const seen = new Set(readLog(project).flatMap((r) => (Date.parse(r.ts) >= since && typeof r.cost === 'number' && r.coverage ? [r.coverage] : [])));
  return COVERAGES.filter((c) => seen.has(c));
}

export function spentUsd(project, run) {
  const since = Date.parse(run.startedAt);
  return readLog(project).reduce((sum, r) => (Date.parse(r.ts) >= since && typeof r.cost === 'number' ? sum + r.cost : sum), 0);
}

export { filesOf };

// A brief a fresh session can work from with no other prompt: the plan's goal, the step's why, files, do, done-when and check.
export function stepBrief(file, step, text = readFileSync(file, 'utf8')) {
  const goal = /^\*\*Goal\*\*:\s*(.+)$/m.exec(text)?.[1];
  const f = step.fields;
  // A declared `Scope` is what the step may change, so it is named; the paths of the `Do` text stand in only for an undeclared one.
  const files = [...new Set([...(f.Files ?? '').split(/\s*,\s*/).filter(Boolean), ...(step.scope?.length ? step.scope : filesOf(f.Do))])];
  return [
    `Step ${step.id} of ${path.basename(file)}: ${step.title}`,
    ...(goal ? [`Goal of the plan: ${goal}`] : []),
    `Why: ${f.Why ?? f.Context ?? goal ?? 'see the plan'}`,
    `Files: ${files.length ? files.join(', ') : 'not named; find them from the Do text'}`,
    ...(f.Do ? [`Do: ${f.Do}`] : []),
    `Done-when: ${step.doneWhen ?? 'the Check passes'}`,
    ...(step.check ? [`Check: ${step.check}`] : []),
    'Work in your own worktree; mark the step with `go-getter plan start` and `go-getter plan done`.',
  ].join('\n');
}

// Agent slots free for this run: the concurrency limit less the linked worktrees other than this one (at least 1).
function freeSlots(project) {
  try {
    const trees = listWorktrees(project);
    const busy = trees.filter((t) => !t.main && path.resolve(t.path) !== path.resolve(project)).length;
    return Math.max(1, worktreeConfig(trees[0].path).max - busy);
  } catch {
    return 1;
  }
}

// Why a step may not be handed out now, apart from its Needs: { code, reason } or null. The one gate of a run's next step
// (`nextInRun`) and of `plan wave` (runs/wave.mjs), so a step a run stops on is never offered as a wave either.
export function runGate(step, run = null, now = new Date()) {
  const id = step.id;
  // A plan-class step drafts a design for the owner's sign-off, so a run stops on it by default (the same as `Human:`).
  if (step.class === 'plan' && !step.human) return { code: 'human-needed', reason: `step ${id} is a plan-class step: its design needs the owner's sign-off` };
  const gate = stepGate(step, now);
  if (gate) return { code: gate.code, reason: gate.reason };
  if (step.state === 'blocked') return { code: 'human-needed', reason: `step ${id} is blocked` };
  const outside = run?.counters?.external?.[id];
  if (outside) return { code: 'external-red', reason: `step ${id} is red for a cause outside the diff: ${outside}; record it in the report, do not fix it here, do not land` };
  const attempts = run?.counters?.attempts?.[id] ?? 0;
  if (attempts >= MAX_ATTEMPTS) return { code: 'red-attempts', reason: `step ${id} failed ${attempts} fix attempts` };
  return null;
}

// Read-only: spend is settled (`settleSpend`) by the caller, never here.
// { step } for the next step to do, { done: true } when the range is finished, { stop: { code, step?, reason } } otherwise.
export function nextInRun(project, { env = process.env, record = true } = {}) {
  const run = activeRun(project, { env });
  if (!run) return { stop: { code: 'no-run', class: classOf('no-run'), reason: 'no run is active' } };
  const stop = (code, reason, step) => {
    const s = { code, class: classOf(code), ...(step ? { step } : {}), reason };
    if (record) {
      noteStop(project, s, { env });
      recordPlanStop(project, s, { env });
    }
    return { stop: s };
  };
  const spent = spentUsd(project, run);
  if (run.spendCapUsd && spent >= run.spendCapUsd) return stop('spend-cap', `spend $${spent.toFixed(2)} has reached the cap of $${run.spendCapUsd}`);
  // A blocking item of the owner queue stops the run as `owner` until a person answers it (plan step S6); default and fyi items never stop it.
  const blocking = openBlocking(run);
  if (blocking) {
    const open = itemsOf(run).filter((i) => i.class === 'blocking' && !i.answer);
    const more = open.length > 1 ? `; ${open.length} blocking items are open (${open.map((i) => i.id).join(', ')}): ask them together` : '';
    return stop('human-needed', `queue item ${blocking.id} blocks the run: ${blocking.question}${blocking.recommendation ? ` (recommended: ${blocking.recommendation})` : ''}${more}; ask the owner at the question tool, then record each answer with: go-getter plan queue answer ${blocking.id} <choice>`, blocking.step);
  }
  // The `context` stop: a long session is handed to a fresh one before it degrades, whatever the area of the work. It is decided here,
  // where the next step would be handed out, so it never lands in the middle of a step.
  // Rule: when the project set `context-tokens` and the size of the parent's context is readable (the host's usage fields in the
  // transcript the hook last saw, else the estimate from the file's size), the measured size alone decides and the call count does not
  // stop the run earlier: the count is only a stand-in for a size nobody could read. Where no size is readable (no transcript path in
  // the record, no such file, an empty one) or `context-tokens` is unset, the parent's own tool calls since the last fresh start,
  // counted by the pre-tool hook in this record (plan step S11), decide against `context-calls` exactly as before.
  const fresh = 'continue in a fresh session with go-getter plan run (the State section and the run record carry the work)';
  const tokenLimit = contextTokensLimit(project);
  const size = tokenLimit ? contextSize(run.transcript) : null;
  if (size) {
    if (size.tokens >= tokenLimit) {
      if (record) noteContinue(project, 'context', null, { env });
      return stop('context', `this session's context is ${size.tokens} tokens (source: ${size.source}), the limit is ${tokenLimit}; ${fresh}`);
    }
  } else {
    const limit = runParams(project)['context-calls'];
    const calls = (run.counters?.calls ?? 0) - (run.counters?.callsBase ?? 0);
    if (calls >= limit) {
      if (record) noteContinue(project, 'context', null, { env });
      return stop('context', `this session made ${calls} of its own tool calls, the limit is ${limit}; ${fresh}`);
    }
  }
  const plan = readPlan(path.join(project, run.plan));
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const external = unitStates(project);
  const planText = readFileSync(path.join(project, run.plan), 'utf8');
  // A phase finished during this run, with steps of a later phase still to do: stop once at the boundary so a fresh session takes the next phase.
  const phases = phaseOf(planText);
  const order = [...new Set([...phases.values()].filter(Boolean))];
  const settled = (sid) => ['done', 'moved'].includes(byId.get(sid)?.state) || run.counters?.skipped?.[sid] || run.counters?.external?.[sid];
  for (const [i, phase] of order.entries()) {
    const ids = [...phases].filter(([, ph]) => ph === phase).map(([sid]) => sid).filter((sid) => byId.has(sid));
    if ((run.phaseStops ?? []).includes(phase) || !ids.some((sid) => run.steps.includes(sid)) || !ids.every(settled)) continue;
    const later = order.slice(i + 1).flatMap((ph) => [...phases].filter(([, p2]) => p2 === ph).map(([sid]) => sid));
    if (!later.some((sid) => run.steps.includes(sid) && !settled(sid))) continue;
    if (record) noteContinue(project, 'phase', phase, { env });
    return stop('phase', `${phase} is done and steps of a later phase remain; continue in a fresh session with go-getter plan run`);
  }
  const unapproved = unapprovedReason(path.join(project, run.plan));
  for (const id of run.steps) {
    const step = byId.get(id);
    if (!step || ['done', 'moved'].includes(step.state)) continue;
    if (run.counters?.skipped?.[id]) continue; // a shape it needs is not on the start sheet; the item is queued (plan step S7)
    if (unapproved) return stop('plan-unapproved', unapproved, id);
    const held = runGate(step, run);
    if (held) return stop(held.code, held.reason, id);
    const attempts = run.counters?.attempts?.[id] ?? 0;
    const open = openNeeds(plan, step, external);
    if (open.length) return stop('needs-open', `step ${id} needs ${open.join(', ')}, which is not done`, id);
    const brief = (st, n) => ({ id: st.id, title: st.title, state: st.state, check: st.check ?? null, doneWhen: st.doneWhen ?? null, brief: stepBrief(path.join(project, run.plan), st, planText), ...(st.fields.Issue ? { issue: st.fields.Issue } : {}), attempts: n });
    const first = brief(step, attempts);
    const steps = [first];
    const taken = [{ unit: id, scope: effectiveScope(step) }];
    const limit = freeSlots(project);
    for (const later of run.steps.slice(run.steps.indexOf(id) + 1)) {
      if (steps.length >= limit) break;
      const cand = byId.get(later);
      if (!cand || cand.state !== 'pending' || stepGate(cand) || cand.class === 'plan') continue;
      if (openNeeds(plan, cand, external).length) continue;
      if (run.counters?.external?.[later]) continue;
      const n = run.counters?.attempts?.[later] ?? 0;
      if (n >= MAX_ATTEMPTS || run.counters?.skipped?.[later]) continue;
      const scope = effectiveScope(cand);
      if (overlapsAny(scope, taken)) continue;
      taken.push({ unit: later, scope });
      steps.push(brief(cand, n));
    }
    return { step: first, steps };
  }
  const skipped = run.counters?.skipped ?? {};
  return { done: true, ...(Object.keys(skipped).length ? { skipped } : {}) };
}
