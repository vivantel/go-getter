// The fixed text of a delegation brief and of a review reply: a leaf module (it imports nothing), so the modules that render agent
// definitions (agents.mjs), briefs and waves (runs/wave.mjs) and the handoff check (handoff.mjs) share it without importing each other.
export const BUDGET_CALLS = 40;
export const SEPARATOR = '--- tail: what follows differs per step ---';

// The head of the brief of delegation.md ("Brief"). `rel` names the plan; the head holds nothing of the step (no id, no goal), so it
// is byte-identical for every step of a cluster and of the plan. It carries the rules that bind a worker (Shell, Stop-if, Conduct,
// Resources and the handoff fields), so that a worker reads no delegation.md and of the plan only the lines its tail names.
export const briefHead = (rel) => [
  `Read: the instruction file of the repo you work in, the paths your brief names and, of ${rel}, the lines its \`Plan:\` line names. Not delegation.md, whose rules for you are these lines, and not the plan beyond those lines.`,
  `Budget: ${BUDGET_CALLS} tool calls.`,
  'Shell: read, list and write files with the file tools. A shell call refused with no reason given is not a stop: redo it once as one plain command, without chaining, redirect or heredoc.',
  'Stop-if: an owner-only decision, an irreversible or outward action, a denial that gives a reason, a denial that names a guardrail or hook, a second refusal of the same end, a fix needing a file outside Own, no repro for a bug.',
  'Conduct: the failing check first, seen failing; the smallest diff inside Own; only the checks of your area; never edit a requirement, test or check to make it pass; never push, never wait on CI, never spawn a writing agent; invent no secrets, sources or decisions; at budget with a failing check, commit what passes where allowed and list the uncommitted files; dispose of what you created.',
  'Resources: before a build, test run or container start, check free disk, memory and load against Limits and the processor count. With one heavy task at a time, write `heavy: <agent>` in the tracking file and remove it when done. Over a limit: remove your own directories, do lighter work first (never sleep), else hand off BLOCKED. Work the project assigns to CI goes to CI.',
  'Return: at most 12 lines of `field: value`, result first: result (DONE | PARTIAL | BLOCKED, the reason in at most 10 words), proven (`command=exit` per check), failing, ruled out (one clause each), files, commits, calls (used/budget), leftovers (slots as `path@HEAD sha`), hand-resolved (conflicted files merged by hand), question (BLOCKED only), detail (a path or none), next.',
].join('\n');

// The reply of a reviewer, as the stop hook checks it (handoff.mjs) and as the reviewer's definition asks for it (agents.mjs).
export const REVIEWER_LINES = 15;
export const REVIEW_FORMAT = `at most ${REVIEWER_LINES} lines, the first starting with PASS | NOTES | BLOCK, then \`file:line, important|nit, finding\``;
