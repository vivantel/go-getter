// Opening a run and advancing it: the one mechanism behind `go-getter plan run` and its deprecated spellings (`plan start --auto`,
// `plan next --auto`, `run start`, `run next`), plan step S5. openRun throws on a refusal; the callers print it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { startRun, activeRun, DEFAULT_HOURS, branchOf } from './record.mjs';
import { readPlan, unapprovedReason } from '../plan.mjs';
import { approvalStatus } from '../plan-approval.mjs';
import { settleSpend } from '../spend/index.mjs';
import { nextInRun } from './next.mjs';
import { syncRunBranch } from '../plan-stale.mjs';
import { APPROVABLE, isApprovable, normaliseFree } from '../gate.mjs';
import { loadPolicy } from '../routing/policy.mjs';
import { adoptedData, packageCapabilities } from '../governance.mjs';
import { telemetryConfig } from '../telemetry/record.mjs';
import { detect } from '../detect.mjs';
import { spendCoverage } from './spend.mjs';
import { runPreflight } from './preconditions.mjs';

// The exact form of a CI wait (plan step S4): one final result, no streaming.
export const WATCH_HINT = 'To wait for CI or a long command: go-getter watch --until done -- <command>';

export const describeRun = (r) => `plan ${r.plan}, steps ${r.steps.join(', ')} (through ${r.through}), started ${r.startedAt}, times out ${r.timeoutAt}${r.spendCapUsd ? `, spend cap $${r.spendCapUsd}` : ''}${r.grants.length ? `, grants: ${r.grants.join(', ')}` : ''}`;

// Opens a run on the plan `file` (absolute) with o = { through, hours, grants }. Returns { record, notice, preflight }; notice is a
// coverage note or null; preflight is what the opened run would trip on later, already queued for the owner (runs/preconditions.mjs).
// `hooks.route` replaces the project's router in the preflight.
export function openRun(project, file, o = {}, hooks = {}) {
  o = { grants: [], ...o };
  if (!existsSync(file)) throw new Error(`no plan at ${path.relative(project, file)}`);
  // A plan that needs approval (it has an Approval line or a store record) starts only on a current store entry; a person may start any other.
  const blocked = unapprovedReason(file);
  if (blocked) throw new Error(blocked);
  const approval = approvalStatus(file);
  const plan = readPlan(file);
  const ids = plan.steps.map((s) => s.id);
  if (o.through !== undefined && !ids.includes(o.through)) throw new Error(`the plan has no step ${o.through}`);
  // The range: the steps not yet done, from the first to --through (default: the last step).
  const last = o.through === undefined ? ids.length - 1 : ids.indexOf(o.through);
  const steps = plan.steps.slice(0, last + 1).filter((s) => ['pending', 'in progress', 'blocked'].includes(s.state)).map((s) => s.id);
  if (!steps.length) throw new Error('no step is left to do in that range');
  // Without --grant, the shapes the project's hitl answer lists (stored as one comma-separated string).
  // The start sheet the person approved names the shapes; a person's explicit --grant replaces it, and a plan approved before sheets existed falls back to the answer.
  const sheet = approval.entry?.sheet;
  const grants = normaliseFree((o.grants.length ? o.grants : (sheet ? sheet.shapes : [].concat(adoptedData(project, 'run-grants') ?? []))).flatMap((g) => String(g).split(',')).map((g) => g.trim()).filter(Boolean));
  const bad = grants.filter((g) => !isApprovable(g));
  if (bad.length) throw new Error(`--grant takes approvable command shapes (${APPROVABLE.join(', ')}, mcp:<server>:<tool>), not ${bad.join(', ')}; tags, releases, publishing and history rewrites always need a human`);
  // The spend cap is read from the telemetry log (runs/next.mjs), so a cap with recording off would never bind.
  const spendCapUsd = loadPolicy(project)?.spendCapUsd ?? null;
  if (spendCapUsd && telemetryConfig(project).recording !== 'metadata-log') throw new Error(`the project sets a spend cap of $${spendCapUsd}, which is read from the telemetry metadata log, and telemetry recording is off. To turn it on, answer the telemetry pack (its recommended answers follow): write a file holding {"acceptedBy":"<who answers>","answers":{"recording":"metadata-log","retention":"30","export":"none"}}, run \`go-getter render-pack telemetry --answers <that file>\` and commit what it writes under docs/; or remove the cap`);
  // A host with no spend reader cannot bind the cap (decision 0144): say so plainly and start anyway.
  const coverage = spendCoverage(detect(project).hostAgents, packageCapabilities(), spendCapUsd);
  const record = startRun(project, { plan: path.relative(project, file).split(path.sep).join('/'), steps, through: steps.at(-1), hours: o.hours ?? sheet?.hours ?? DEFAULT_HOURS, spendCapUsd, grants, approval: approval.state === 'approved' ? approval.id : null, spendMetered: spendCapUsd ? coverage.metered : null, branch: branchOf(project) }, { replace: o.replace });
  if (coverage.notice) console.error(`run: ${coverage.notice}`);
  // The preflight runs once, here, where the run opens: a later `plan run` on the active run does not repeat it.
  const preflight = runPreflight(project, file, { route: hooks.route });
  for (const line of preflight.lines) console.error(line);
  return { record, notice: coverage.notice ?? null, preflight };
}

// The run's next step, or why it stops (plan step S1: the plan is read from this branch after the default branch is merged, or not read at all).
// Returns { code, result }: code is the exit code, result is nextInRun's answer; or { code: 1, error } when the branch cannot be synced.
export function advanceRun(project) {
  const active = activeRun(project);
  const synced = active ? syncRunBranch(project) : { ok: true };
  if (!synced.ok) return { code: 1, error: synced.reason };
  // After the sync: the plan may reach this branch only with that merge.
  if (active && !existsSync(path.join(project, active.plan))) return { code: 1, error: `the active run's plan ${active.plan} is not on this branch; switch back to its branch, or end it with: go-getter plan stop ${active.plan} and name your plan` };
  if (active?.spendCapUsd) settleSpend(project, active);
  const result = nextInRun(project);
  return { code: result.step || result.done ? 0 : 1, result };
}

// What a person reads of an advance: the step and the steps beside it, the finished range, or the stop.
export function printAdvance(result, { json, endHint }) {
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.step) {
    const line = (st) => `step ${st.id} ${st.title}\n${st.brief}`;
    console.log(`next: ${line(result.step)}`);
    for (const st of result.steps.slice(1)) console.log(`parallel: ${line(st)}`);
    console.log(WATCH_HINT);
  } else if (result.done) {
    const skipped = Object.entries(result.skipped ?? {});
    console.log(`the run range is finished${skipped.length ? ` except step${skipped.length > 1 ? 's' : ''} ${skipped.map(([id, shape]) => `${id} (needs ${shape}, not on the start sheet)`).join(', ')}; see go-getter plan queue list` : ''}; end the run with: ${endHint}`);
  }
  else console.log(`stop (${result.stop.code}): ${result.stop.reason}; hand over to the user`);
}
