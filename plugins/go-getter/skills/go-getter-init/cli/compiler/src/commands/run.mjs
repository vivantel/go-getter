// go-getter run start <plan> [--through N] [--hours H] [--grant <id>]... | status [--json] | next [--json] | attempt <step> | end
// An autonomous run (decisions 0130, 0186): started on an approved plan or by a person; the record is read by the pre-tool hook. `end` and
// `--grant` change what an agent may do, so a person runs them; the hook refuses an agent's call to either.
import path from 'node:path';
import { activeRun, lastRun, endRun, noteEvent, noteExternal, owesReport } from '../runs/record.mjs';
import { repoRoot } from '../plan.mjs';
import { openRun, advanceRun, printAdvance, describeRun } from '../runs/open.mjs';
import { buildReport, reportStep, runPlanPath } from '../runs/report.mjs';
import { planIssue, relPlan } from '../trackers/write.mjs';

export { WATCH_HINT } from '../runs/open.mjs';

const USAGE = 'usage: go-getter run start <plan> [--through N] [--hours H] [--grant <id>]... | status [--json] | next [--json] | attempt <step> | end';

function parseStart(rest) {
  const o = { grants: [] };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const value = () => (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : null);
    if (rest[i] === '--through') o.through = value();
    else if (rest[i] === '--hours') o.hours = Number(value());
    else if (rest[i] === '--grant') o.grants.push(value());
    else if (rest[i].startsWith('--')) return null;
    else positional.push(rest[i]);
  }
  if (positional.length !== 1 || o.through === null || o.grants.includes(null) || (o.hours !== undefined && Number.isNaN(o.hours))) return null;
  return { ...o, plan: positional[0] };
}

export default async function runCommand({ args, quiet }) {
  const [sub, ...rest] = args;
  if (!quiet) console.error('run: deprecated, use go-getter plan run (plan status to read, plan attempt, plan stop)');
  const project = repoRoot(process.cwd());
  try {
    if (sub === 'status' && rest.every((a) => a === '--json')) {
      const active = activeRun(project);
      if (rest.includes('--json')) console.log(JSON.stringify({ active, last: lastRun(project) }, null, 2));
      else console.log(active ? `run active: ${describeRun(active)}` : 'no run is active');
      return 0;
    }
    // The next step of the range, or why the run stops and hands over (exit 1). Metadata only.
    if (sub === 'next' && rest.every((a) => a === '--json')) {
      const { code, result, error } = advanceRun(project);
      if (error) {
        console.error(`run: ${error}`);
        return 1;
      }
      printAdvance(result, { json: rest.includes('--json'), endHint: 'go-getter plan stop' });
      return code;
    }
    // One failed fix attempt on a step (red CI or a failing check); two stop the run on that step.
    // A red check whose cause is outside the diff: recorded as such, counting no fix attempt; `run next` then stops as external-red.
    if (sub === 'attempt' && rest[1] === '--external') {
      const cause = rest.slice(2).join(' ').trim();
      if (!cause) throw new Error('attempt --external needs the cause, one line: plan attempt <id> --external "<cause>"');
      const text = noteExternal(project, rest[0], cause);
      if (text === null) throw new Error(`no active run has step ${rest[0]}`);
      console.log(`external cause recorded for step ${rest[0]}: ${text}; the run stops on it, no fix attempt counted`);
      return 0;
    }
    if (sub === 'attempt' && rest.length === 1) {
      const n = noteEvent(project, 'attempt', rest[0]);
      if (n === null) throw new Error(`no active run has step ${rest[0]}`);
      console.log(`attempt ${n} recorded for step ${rest[0]}`);
      return 0;
    }
    if (sub === 'end' && !rest.length) {
      // A run that timed out, or went with its released pool slot, is no longer active but still owes its report.
      const done = endRun(project, { reason: 'ended' }) ?? (owesReport(lastRun(project)) ? lastRun(project) : null);
      if (!done) {
        console.log('no run is active');
        return 1;
      }
      console.log(`run ${done.endReason === 'timeout' ? 'timed out' : 'ended'}: ${describeRun(done)}`);
      // The report goes to the issue of the range's last step after the tracker's secret and personal-data check; without an issue, or
      // when the post is refused, it is printed.
      const { text, steps } = buildReport(project, done);
      const id = reportStep(steps);
      const file = path.resolve(project, runPlanPath(project, done));
      const posted = id ? await planIssue(project, file, relPlan(project, file), 'comment', id, { text }) : null;
      if (posted?.ok) console.log(`report posted: ${posted.message}`);
      else console.log(`${posted ? `report not posted (${posted.error})` : 'report (the plan has no issue to post it on)'}:\n\n${text}`);
      return 0;
    }
    if (sub === 'start') {
      const o = parseStart(rest);
      if (!o) {
        console.error(USAGE);
        return 2;
      }
      const { record, notice } = openRun(project, path.resolve(project, o.plan), o);
      if (notice) console.error(`run: ${notice}`);
      console.log(`run started: ${describeRun(record)}`);
      return 0;
    }
  } catch (err) {
    console.error(`run: ${err.message.split('\n')[0]}`);
    return 1;
  }
  console.error(USAGE);
  return 2;
}
