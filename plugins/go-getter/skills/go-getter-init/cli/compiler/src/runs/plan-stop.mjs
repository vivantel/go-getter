// RP1 (docs/plans/run-plan-autonomy.md): one `plan:stop` telemetry line for every stop `go-getter plan run` returns, so the avoidable
// stops of a run are counted exactly and attributed to a plugin version instead of read from reports by keyword.
// Metadata only (guardrail telemetry-records-metadata-only): the class and code from the stop table, numbers since the run opened, the
// plugin version, and whether the ready set and the gate signature changed since the last stop. No reason text, step title or command.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPlan } from '../plan.mjs';
import { recordQuietly } from '../telemetry/record.mjs';
import { FIELDS } from '../telemetry/schema.mjs';
import { updateActive } from './record.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// The plugin version of the running go-getter; `unknown` when the package file cannot be read (it is also the baseline arm's value).
export function pluginVersion() {
  try {
    const v = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    return FIELDS.version(v) ? v : 'unknown';
  } catch {
    return 'unknown';
  }
}

// What a rerun would face: the stop code and step, each step of the run with its marker, and each queue item with whether it is answered.
// A stop whose signature equals the last one gained nothing from the owner or the world in between.
export function gateSignature(project, run, stop) {
  let states = [];
  try {
    states = readPlan(path.join(project, run.plan)).steps.filter((s) => run.steps.includes(s.id)).map((s) => `${s.id}=${s.state}`);
  } catch {
    // an unreadable plan is part of the signature as the empty list
  }
  const queue = (run.queue ?? []).map((i) => `${i.id}:${i.class}:${i.answer === undefined ? 'open' : 'answered'}`);
  const skipped = Object.keys(run.counters?.skipped ?? {});
  const external = Object.keys(run.counters?.external ?? {});
  const body = JSON.stringify({ code: stop.code, step: stop.step ?? null, states, queue, skipped, external, attempts: run.counters?.attempts ?? {} });
  return createHash('sha256').update(body).digest('hex').slice(0, 16);
}

// Writes the record when the project's telemetry is on, and keeps the signature in the run record. Never throws.
export function recordPlanStop(project, stop, { env = process.env, now = () => new Date() } = {}) {
  try {
    let fields = null;
    updateActive(project, (run) => {
      const sig = gateSignature(project, run, stop);
      fields = {
        event: 'plan:stop',
        stopClass: stop.class,
        stopCode: stop.code,
        calls: Math.max(0, (run.counters?.calls ?? 0)),
        minutes: Math.round(Math.max(0, (now().getTime() - Date.parse(run.startedAt)) / 60000) * 10) / 10,
        version: pluginVersion(),
        changed: run.lastStopSig !== sig,
      };
      run.lastStopSig = sig;
    }, { env, now });
    return fields ? recordQuietly(project, fields) : false;
  } catch {
    return false;
  }
}

// Counts of the day's `plan:stop` lines by class, by code and by plugin version, and how many repeated the last stop unchanged.
export function summarizePlanStops(records, date) {
  const out = { total: 0, byClass: {}, byCode: {}, byVersion: {}, unchanged: 0 };
  for (const r of records) {
    if (r.event !== 'plan:stop' || (date && String(r.ts).slice(0, 10) !== date)) continue;
    out.total += 1;
    out.byClass[r.stopClass] = (out.byClass[r.stopClass] ?? 0) + 1;
    out.byCode[r.stopCode] = (out.byCode[r.stopCode] ?? 0) + 1;
    out.byVersion[r.version ?? 'unknown'] = (out.byVersion[r.version ?? 'unknown'] ?? 0) + 1;
    if (r.changed === false) out.unchanged += 1;
  }
  return out;
}
