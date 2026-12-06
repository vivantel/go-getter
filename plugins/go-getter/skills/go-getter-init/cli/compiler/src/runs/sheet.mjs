// The start sheet of a plan (plan step S7, decision draft-single-run-flow): the one thing a person approves before a run may start.
// It lists what the run may do without asking again: the command shapes (the project's `run-grants` answer plus each step's `Grants:`),
// the long-lead owner actions the plan needs (steps a person must do), the `default` decisions to confirm, the caps, and the `delivery` and
// `empty-run` answers. It is stored with the plan approval, so approving it is the act that lets `plan run` open a run, and a changed
// `Grants:` line is a different plan (plan-approval.mjs hashes it).
import { readFileSync } from 'node:fs';
import { readPlan } from '../plan.mjs';
import { adoptedData } from '../governance.mjs';
import { isApprovable, normaliseFree } from '../gate.mjs';
import { loadPolicy } from '../routing/policy.mjs';
import { DEFAULT_HOURS } from './record.mjs';

export const DELIVERIES = ['per-step', 'per-phase', 'per-run'];
export const EMPTY_RUNS = ['none', 'note-pr'];
const words = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

export function buildSheet(project, file) {
  const text = readFileSync(file, 'utf8');
  const plan = readPlan(file);
  const answered = [].concat(adoptedData(project, 'run-grants') ?? []).flatMap(words);
  const perStep = plan.steps.flatMap((s) => words(s.fields.Grants));
  const shapes = [...new Set(normaliseFree([...answered, ...perStep]))].filter(isApprovable);
  const delivery = adoptedData(project, 'delivery');
  const emptyRun = adoptedData(project, 'empty-run');
  return {
    shapes,
    longLead: plan.steps.filter((s) => s.human || s.owner === 'human' || (s.class === 'plan' && !s.human)).map((s) => ({ step: s.id, what: s.human || (s.owner === 'human' ? 'owned by a person' : 'a design for sign-off') })),
    defaults: [...text.matchAll(/^\*\*Default\*\*:\s*(.+)$/gm)].map((m) => m[1].trim()),
    hours: DEFAULT_HOURS,
    spendCapUsd: loadPolicy(project)?.spendCapUsd ?? null,
    delivery: DELIVERIES.includes(delivery) ? delivery : 'per-phase',
    emptyRun: EMPTY_RUNS.includes(emptyRun) ? emptyRun : 'none',
  };
}

export function formatSheet(sheet, { id, rel }) {
  return [
    `start sheet for ${rel} (approval ${id})`,
    `- command shapes: ${sheet.shapes.length ? sheet.shapes.join(', ') : 'none'} (a shape not listed is denied, queued and its step skipped)`,
    `- long-lead owner actions: ${sheet.longLead.length ? sheet.longLead.map((l) => `${l.step} (${l.what})`).join('; ') : 'none'}`,
    `- defaults to confirm: ${sheet.defaults.length ? sheet.defaults.join('; ') : 'none'}`,
    `- caps: ${sheet.hours} hours${sheet.spendCapUsd ? `, spend $${sheet.spendCapUsd}` : ', no spend cap'}`,
    `- delivery: ${sheet.delivery}`,
    `- empty-run: ${sheet.emptyRun}`,
    'Approving this sheet is the one act that starts the run: the next `go-getter plan run` opens it, and any actor may end it with `go-getter plan stop`.',
  ].join('\n');
}
