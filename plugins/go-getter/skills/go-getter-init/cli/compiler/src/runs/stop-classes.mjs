// Every stop code belongs to one class, named by what unblocks the run (decision draft-single-run-flow item 3, plan step S2).
// `repeated-denial` stays in `owner` until step S7 turns a denied shape into a queue item and removes the stop.
export const STOP_CLASSES = {
  'human-needed': 'owner', 'plan-unapproved': 'owner', 'spend-cap': 'owner', 'no-run': 'owner', 'repeated-denial': 'owner',
  window: 'time', timeout: 'time',
  'needs-open': 'blocked', 'red-attempts': 'blocked',
  'external-red': 'external',
  context: 'continue', phase: 'continue',
};
export const STOP_VERDICTS = { owner: 'WAITING-OWNER', time: 'WAITING-TIME', blocked: 'BLOCKED', external: 'WAITING-EXTERNAL', continue: 'CONTINUE' };
export function classOf(code) {
  const cls = STOP_CLASSES[code];
  if (!cls) throw new Error(`unmapped stop code: ${code}`);
  return cls;
}
