// The owner queue of a run (plan step S6, decision draft-single-run-flow): questions that belong to a person, kept in the run record so
// they are asked once, together, at a stop. A `blocking` item stops the run as `owner` until it is answered; a `default` item does not
// stop: the run proceeds on its recommendation and records the alternative so the owner can reverse it at the next ask; an `fyi` item
// only informs. Items are deduplicated by id, which defaults to a hash of the class and the question.
import { createHash } from 'node:crypto';
import { activeRun, updateActive, grantShape } from './record.mjs';
import { isApprovable } from '../gate.mjs';

export const QUEUE_CLASSES = ['blocking', 'default', 'fyi'];
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export const itemId = (cls, question) => `q-${createHash('sha256').update(`${cls}\n${clean(question, 400).toLowerCase()}`).digest('hex').slice(0, 8)}`;

// Adds an item to the active run. Returns { item, added } (added is false for a duplicate id), or null when no run is active.
// A `default` item needs a recommendation: it is what the run proceeds on.
export function addItem(project, { id, class: cls0, question, options = [], recommendation, proceeds, step, shape }, { env = process.env } = {}) {
  let cls = cls0;
  if (!QUEUE_CLASSES.includes(cls)) throw new Error(`the class is one of ${QUEUE_CLASSES.join(', ')}`);
  const q = clean(question, 400);
  if (!q) throw new Error('an item needs a question');
  const opts = options.map((o) => clean(o, 200)).filter(Boolean);
  const rec = clean(recommendation, 200);
  // An item with a recommendation and a `proceeds` line says the run can go on without the answer: that is a `default`, not a stop.
  if (cls === 'blocking' && rec && clean(proceeds, 200)) cls = 'default';
  if (cls === 'default' && !rec) throw new Error('a default item needs a recommendation: it is what the run proceeds on');
  if (rec && opts.length && !opts.includes(rec)) throw new Error('the recommendation is one of the options');
  const item = { id: clean(id, 40) || itemId(cls, q), class: cls, question: q, ...(opts.length ? { options: opts } : {}), ...(rec ? { recommendation: rec } : {}), ...(clean(proceeds, 200) ? { proceeds: clean(proceeds, 200) } : {}), ...(step ? { step: clean(step, 40) } : {}), ...(shape ? { shape: clean(shape, 60) } : {}) };
  return updateActive(project, (run) => {
    const queue = (run.queue ??= []);
    const same = queue.find((i) => i.id === item.id);
    if (same) return { item: same, added: false };
    queue.push(item);
    return { item, added: true };
  }, { env });
}

// Answers an item (a person's act). Returns the item, or null when no run is active or there is no such item.
export function answerItem(project, id, choice, { env = process.env } = {}) {
  const answer = clean(choice, 200);
  if (!answer) throw new Error('an answer is needed');
  return updateActive(project, (run) => {
    const item = (run.queue ?? []).find((i) => i.id === id);
    if (!item) return null;
    item.answer = answer;
    return item;
  }, { env });
}

// A person's `grant` on an item that names a shape adds the shape to the run and brings back the steps skipped for it.
export function answerAndApply(project, id, choice, { env = process.env } = {}) {
  const item = answerItem(project, id, choice, { env });
  if (item && item.shape && String(choice).trim() === 'grant' && isApprovable(item.shape)) grantShape(project, item.shape, { env });
  return item;
}

export const itemsOf = (run) => run?.queue ?? [];
export const listItems = (project, { env = process.env } = {}) => itemsOf(activeRun(project, { env }));
// The first blocking item that has no answer, or undefined.
export const openBlocking = (run) => itemsOf(run).find((i) => i.class === 'blocking' && !i.answer);

export function formatItem(i) {
  const lines = [`${i.id} [${i.class}${i.answer ? `, answered: ${i.answer}` : ''}]${i.step ? ` step ${i.step}` : ''}: ${i.question}`];
  if (i.options) lines.push(`  options: ${i.options.join(' | ')}`);
  if (i.recommendation) lines.push(`  recommendation: ${i.recommendation}`);
  if (i.proceeds) lines.push(`  proceeds meanwhile: ${i.proceeds}`);
  return lines.join('\n');
}
