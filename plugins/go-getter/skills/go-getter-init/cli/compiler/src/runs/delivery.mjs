// When a run's pull request opens, and what a run with nothing to do does (plan step S8). Both read the project's answers (runs/params.mjs).
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parsePlan } from '../plan.mjs';
import { cleanGitEnv } from '../git-env.mjs';

// The `## Phase ...` section each step id sits in (steps before the first phase heading share the phase ''), as a Map in plan order.
export function phaseOf(text) {
  const out = new Map();
  let phase = '';
  for (const line of text.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) phase = /^Phase\b/i.test(h[1]) ? h[1] : phase;
    const s = /^###\s+(\S+)\s/.exec(line);
    if (s) out.set(s[1], phase);
  }
  return out;
}

// Whether a pull request is held back for now: { hold, reason }. `per-step` never holds; `per-phase` holds while the phase of the latest
// finished step still has steps to do; `per-run` holds while the run's range has steps to do. A step skipped for a missing shape or recorded
// as red outside the diff is not waited for.
export function deliveryHold(planText, run, delivery) {
  if (delivery === 'per-step') return { hold: false };
  const plan = parsePlan(planText);
  const phases = phaseOf(planText);
  const state = new Map(plan.steps.map((s) => [s.id, s.state]));
  const waiting = (id) => !['done', 'moved'].includes(state.get(id)) && !run.counters?.skipped?.[id] && !run.counters?.external?.[id];
  const inRange = run.steps.filter((id) => state.has(id));
  if (delivery === 'per-run') {
    const open = inRange.filter(waiting);
    return open.length ? { hold: true, reason: `delivery is per-run and step${open.length > 1 ? 's' : ''} ${open.join(', ')} of the run are not done` } : { hold: false };
  }
  const finished = inRange.filter((id) => state.get(id) === 'done');
  if (!finished.length) return { hold: false };
  const current = phases.get(finished.at(-1));
  const open = inRange.filter((id) => phases.get(id) === current && waiting(id));
  return open.length ? { hold: true, reason: `delivery is per-phase and ${current || 'the plan'} still has step${open.length > 1 ? 's' : ''} ${open.join(', ')} to do` } : { hold: false };
}

const git = (project, ...a) => execFileSync('git', a, { cwd: project, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// An empty run (every step of the plan is done): nothing opens, nothing is asked. With `empty-run: note-pr` and an open pull request on the
// current branch, the State section is written and committed there; on any other branch nothing is committed. Returns the line to print.
export async function emptyRun(project, file, { answer, writeState, ghRun }) {
  if (answer !== 'note-pr') return 'nothing to do: every step of the plan is done; report only (empty-run: none)';
  let open = false;
  try {
    open = JSON.parse(ghRun(['pr', 'view', '--json', 'state']))?.state === 'OPEN';
  } catch {
    open = false;
  }
  if (!open) return 'nothing to do: every step of the plan is done; report only (empty-run: note-pr, but this branch has no open pull request)';
  if (!(await writeState())) return 'nothing to do: every step of the plan is done; the State note is already current (empty-run: note-pr)';
  git(project, 'add', '--', path.relative(project, file));
  git(project, 'commit', '-q', '-m', 'docs(plans): State note of an empty run\n\nWhy: a run with nothing to do leaves its State where the next session reads it, on the branch that already has an open pull request.');
  return 'nothing to do: every step of the plan is done; committed a State note onto the branch with the open pull request (empty-run: note-pr)';
}
