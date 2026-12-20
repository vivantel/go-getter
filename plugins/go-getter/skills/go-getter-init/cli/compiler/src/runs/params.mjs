// The run's parameters (plan steps S8 and S10): project answers of the hitl pack, read the way `run-grants` is (the first active decision
// carrying the key). Each has one default, which is the pack's recommended option; a value the code does not know falls back to it.
import { adoptedData } from '../governance.mjs';

export const PARAMS = {
  delivery: { options: ['per-step', 'per-phase', 'per-run'], default: 'per-phase' },
  'empty-run': { options: ['none', 'note-pr'], default: 'none' },
  'slot-tool': { options: ['pool', 'worktree', 'none'], default: 'pool' },
  landing: { options: ['ship', 'pr-only', 'manual'], default: 'ship' },
  'ci-log': { options: ['watch', 'run-log'], default: 'watch' },
  'finish-checks': { options: ['step-check', 'step-and-suite'], default: 'step-check' },
  'commit-subject': { options: ['conventional', 'free'], default: 'conventional' },
  attribution: { options: ['trailers', 'none'], default: 'trailers' },
  'ci-repo-ask': { options: ['detect', 'ask'], default: 'detect' },
  'disk-floor-mb': { number: true, min: 100, max: 999999, default: 2048 },
  'self-accept': { options: ['off', 'on'], default: 'off' },
  'context-calls': { number: true, min: 1, max: 100000, default: 150 },
};

export function runParams(project) {
  const out = {};
  for (const [id, spec] of Object.entries(PARAMS)) {
    const value = adoptedData(project, id);
    if (spec.number) {
      const n = Number(value);
      out[id] = Number.isInteger(n) && n >= spec.min && n <= spec.max ? n : spec.default;
    } else out[id] = spec.options.includes(value) ? value : spec.default;
  }
  return out;
}
