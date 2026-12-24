// The fixed text of a delegation brief and of a review reply: a leaf module (it imports nothing), so the modules that render agent
// definitions (agents.mjs), briefs and waves (runs/wave.mjs) and the handoff check (handoff.mjs) share it without importing each other.
export const BUDGET_CALLS = 40;
export const SEPARATOR = '--- tail: what follows differs per step ---';

// The head of the brief of delegation.md ("Brief"). `rel` names the plan; the head holds nothing of the step (no id, no goal), so it
// is byte-identical for every step of a cluster and of the plan.
export const briefHead = (rel) => [
  `Read: the run-plan skill's delegation.md in full (Conduct, Handoff, Resources and Cleanup bind you); the instruction file of the repo you work in; ${rel}.`,
  `Budget: ${BUDGET_CALLS} tool calls.`,
  'Stop-if: an owner-only decision, an irreversible or outward action, a guardrail or hook denial, a fix needing a file outside Own, no repro for a bug.',
  'Return: the handoff in the delegation.md format, at most 12 lines of `field: value`.',
].join('\n');

// The reply of a reviewer, as the stop hook checks it (handoff.mjs) and as the reviewer's definition asks for it (agents.mjs).
export const REVIEWER_LINES = 15;
export const REVIEW_FORMAT = `at most ${REVIEWER_LINES} lines, the first starting with PASS | NOTES | BLOCK, then \`file:line, important|nit, finding\``;
