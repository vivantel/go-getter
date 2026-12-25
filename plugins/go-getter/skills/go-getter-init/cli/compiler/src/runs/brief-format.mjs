// The fixed text of a delegation brief and of a review reply: a leaf module (it imports nothing), so the modules that render agent
// definitions (agents.mjs), briefs and waves (runs/wave.mjs) and the handoff check (handoff.mjs) share it without importing each other.
export const BUDGET_CALLS = 40;
export const SEPARATOR = '--- tail: what follows differs per step ---';

// The head of the brief of delegation.md ("Brief"). `rel` names the plan; the head holds nothing of the step (no id, no goal), so it
// is byte-identical for every step of a cluster and of the plan. It carries the rules that bind a worker (Shell, Stop-if, Conduct and
// the handoff fields), so that a worker reads neither delegation.md nor the plan: each of those reads was paid once per agent.
export const briefHead = (rel) => [
  `Read: the instruction file of the repo you work in and the paths your brief names. Not delegation.md, whose rules for you are these lines, and not ${rel}, whose step your brief holds.`,
  `Budget: ${BUDGET_CALLS} tool calls.`,
  'Shell: read, list and write files with the file tools. A shell call refused with no reason given is not a stop: redo it once as one plain command, without chaining, redirect or heredoc.',
  'Stop-if: an owner-only decision, an irreversible or outward action, a denial that names a guardrail or hook, a second refusal of the same end, a fix needing a file outside Own, no repro for a bug.',
  'Conduct: the failing check first, seen failing; the smallest diff inside Own; only the checks of your area; never edit a requirement, test or check to make it pass; never push; dispose of what you created.',
  'Return: at most 12 lines of `field: value`, result first: result (DONE | PARTIAL | BLOCKED, the reason in at most 10 words), proven (`command=exit` per check), failing, files, commits, calls (used/budget), leftovers, question (BLOCKED only), detail (a path or none), next.',
].join('\n');

// The reply of a reviewer, as the stop hook checks it (handoff.mjs) and as the reviewer's definition asks for it (agents.mjs).
export const REVIEWER_LINES = 15;
export const REVIEW_FORMAT = `at most ${REVIEWER_LINES} lines, the first starting with PASS | NOTES | BLOCK, then \`file:line, important|nit, finding\``;
