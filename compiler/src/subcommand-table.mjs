// The one list of go-getter's subcommands (S4b of docs/plans/single-run-flow.md). A verb whose usage line lists `a|b|c` has one row per
// subcommand here; help is generated from these rows and from nothing else: `go-getter <verb>` lists them, `go-getter <verb> <sub> --help`
// prints one, `go-getter help --json` prints all. A flag variant that behaves as its own thing has its own row, named `<sub> <flag>`.
// compiler/test/subcommand-table.test.mjs keeps the rows, each module's usage line and the flags the module reads in agreement.
// A row: name, summary (one sentence), usage (starts with `<verb> <name>`), flags ([{ name, meaning }]), status ('current' or
// 'deprecated'; a deprecated row names `replacedBy`, a `<verb> <sub> [flag]` that is a row).

const AS = { name: '--as', meaning: 'act as this worker (default: the caller)' };
const KIND = { name: '--kind', meaning: 'worker kind: human, agent or ci' };
const REMOTE = { name: '--remote', meaning: 'the git remote that holds the shared ledger' };
const JSON_F = { name: '--json', meaning: 'machine-readable output' };
const DRY = { name: '--dry-run', meaning: 'show what would happen and change nothing' };
const row = (verb, name, summary, tail, flags = [], extra = {}) => ({ name, summary, usage: `${verb} ${name}${tail ? ` ${tail}` : ''}`, flags, status: 'current', ...extra });
const dep = (verb, name, summary, tail, flags, replacedBy) => row(verb, name, summary, tail, flags, { status: 'deprecated', replacedBy });

export const SUBCOMMANDS = {
  plan: [
    row('plan', 'status', 'Read a plan and show every step with its marker; starts and advances nothing.', '[plan] [--json] [--from-default]', [JSON_F, { name: '--from-default', meaning: 'read the plan as it is on the default branch' }]),
    row('plan', 'start', 'Mark a step in progress and optionally open its worktree.', '<id> [plan] [--worktree <slug>]', [{ name: '--worktree', meaning: 'slug of the worktree to open for the step' }]),
    row('plan', 'run', 'The one verb that acts: continue the active run, or open one on an approved plan, and return the next step or the stop.', '[plan] [--through N] [--hours H] [--grant <id>]... [--json]', [{ name: '--through', meaning: 'last step number the run may reach (opening only)' }, { name: '--hours', meaning: 'wall-clock cap of the run (opening only)' }, { name: '--grant', meaning: 'a grant id the run may use (opening only; a person runs it)' }, JSON_F]),
    row('plan', 'next --json', 'List the steps that are ready now; reads only and starts nothing.', '[plan]', [JSON_F]),
    dep('plan', 'next', 'Acts as plan run.', '[plan]', [], 'plan run'),
    dep('plan', 'next --auto', 'Acts as plan run.', '[--json]', [{ name: '--auto', meaning: 'kept for old callers' }, JSON_F], 'plan run'),
    dep('plan', 'start --auto', 'Opens a run; plan run opens one on the first call.', '[plan] [--through N] [--hours H] [--grant <id>]...', [{ name: '--auto', meaning: 'start a run instead of one step' }, { name: '--through', meaning: 'last step number the run may reach' }, { name: '--hours', meaning: 'wall-clock cap of the run' }, { name: '--grant', meaning: 'a grant id the run may use (repeatable)' }], 'plan run'),
    row('plan', 'queue', 'Keep the owner queue of the active run: add an item, list them, or have a person answer one.', 'add --class blocking|default|fyi --question <q> [--option <o>]... [--recommend <o>] [--proceeds <t>] [--step <id>] [--id <id>] | list [--json] | answer <id> <choice>', [{ name: '--class', meaning: 'blocking stops the run as owner, default proceeds on the recommendation, fyi only informs' }, { name: '--question', meaning: 'the question for the owner' }, { name: '--option', meaning: 'one choice (repeatable)' }, { name: '--recommend', meaning: 'the recommended option; the run proceeds on it for a default item' }, { name: '--proceeds', meaning: 'what the run does meanwhile' }, { name: '--step', meaning: 'the step the item belongs to' }, { name: '--id', meaning: 'a stable id (default: a hash of class and question, so a repeat is deduplicated)' }, JSON_F]),
    row('plan', 'state', 'Write the plan\'s State section from the step markers, the run record and the issue state.', '[plan] [--check]', [{ name: '--check', meaning: 'write nothing; exit 1 when the section is out of date' }]),
    row('plan', 'done', 'Mark a step done.', '<id> [plan]'),
    row('plan', 'finish-step', 'Run a step\'s Check in the checkout of its Repo and, when it passes, mark it done, add a Progress line, write State, commit and push the plan.', '<id> [plan] [--repo-dir <path>] [--no-push] [--beside <paths>]', [{ name: '--repo-dir', meaning: 'the checkout of the step\'s Repo, where the Check runs (default: this project, when Repo is absent or names it)' }, { name: '--no-push', meaning: 'commit the plan and push nothing' }, { name: '--beside', meaning: 'paths other workers of a shared checkout are writing, comma-separated: their uncommitted changes outside the step\'s Scope do not refuse it (used by plan drive)' }]),
    row('plan', 'brief', 'Print the delegation brief of one step, filled from the plan: a head that is the same for every step of its cluster, a separator line, and the step\'s own tail.', '<step> [plan] [--json]', [JSON_F]),
    row('plan', 'drive', 'Prototype: run the plan\'s loop as a script, calling a model only for the work of a step, a review, or what went wrong; stops with exit 1 and the reason on anything else.', '[plan] [--host <id>] [--max-concurrent <n>] [--host-arg <arg>]...', [{ name: '--host', meaning: 'the host whose headless sessions do the work (default: the first host of this project that has them)' }, { name: '--max-concurrent', meaning: 'worker sessions at once (default 3)' }, { name: '--host-arg', meaning: 'one argument passed to every worker session of the host; repeat it' }]),
    row('plan', 'wave', 'Compute the waves of the steps that are not done from Needs and non-overlapping Scope, longest chain first, with each group\'s executor, routed model, inline or delegate, and warm; the steps a run would stop on are listed as held, each with the reason.', '[plan] [--json]', [JSON_F]),
    row('plan', 'review-packet', 'Write the files a reviewer reads into one directory: the spec of the step(s), the diff, and only the guardrails and decisions whose declared paths or tags can apply; name the review depth.', '<step>[,<step>...] [plan] [--base <ref>] [--since <sha> --findings <file>] [--repo-dir <path>] [--out <dir>] [--json]', [{ name: '--base', meaning: 'the ref the change is compared with (default: the default branch\'s remote ref)' }, { name: '--since', meaning: 'only the change after this commit, for a second round; needs --findings' }, { name: '--findings', meaning: 'the earlier findings, copied in as findings.md' }, { name: '--repo-dir', meaning: 'the checkout of the step\'s Repo, whose diff and rules are read (default: this project, when Repo is absent or names it)' }, { name: '--out', meaning: 'the packet directory (default: .go-getter/state/review-packets/<plan>-<steps>)' }, JSON_F]),
    row('plan', 'attempt', 'Record a red check of the active run, or one whose cause is outside the diff.', '<id> [--external "<cause>"]', [{ name: '--external', meaning: 'one-line cause outside the diff; counts no fix attempt' }]),
    row('plan', 'stop', 'End the active run.', '[plan]'),
    row('plan', 'issue', 'Create, comment on or close the GitHub issue of a step.', 'create|comment|close <id> [plan] [--dry-run] [--text <t> | --stdin] [--reason completed|not-planned]', [DRY, { name: '--text', meaning: 'body of the comment or issue' }, { name: '--stdin', meaning: 'read the body from standard input' }, { name: '--reason', meaning: 'close reason: completed or not-planned' }]),
    row('plan', 'draft', 'Draft a plan from a goal with a planner and a reviewer command.', '"<goal>" [--planner <cmd>] [--reviewer <cmd>] [--risk <file>]', [{ name: '--planner', meaning: 'command that writes the draft' }, { name: '--reviewer', meaning: 'command that reviews it' }, { name: '--risk', meaning: 'risk file read by the reviewer' }]),
    row('plan', 'approve', 'Approve a drafted plan.', '[plan]'),
    row('plan', 'approval-question', 'Print the question whose answer at the question tool approves a plan.', '[plan]'),
  ],
  run: [
    dep('run', 'start', 'Open a run on a plan.', '<plan> [--through N] [--hours H] [--grant <id>]...', [{ name: '--through', meaning: 'last step number the run may reach' }, { name: '--hours', meaning: 'wall-clock cap' }, { name: '--grant', meaning: 'a grant id the run may use' }], 'plan run'),
    dep('run', 'status', 'Show the active run.', '[--json]', [JSON_F], 'plan status'),
    dep('run', 'next', 'Return the run\'s next step or its stop.', '[--json]', [JSON_F], 'plan run'),
    dep('run', 'attempt', 'Record a red check of the run.', '<step> [--external "<cause>"]', [{ name: '--external', meaning: 'one-line cause outside the diff' }], 'plan attempt'),
    dep('run', 'end', 'End the run.', '', [], 'plan stop'),
  ],
  work: [
    row('work', 'accept', 'Accept a unit after its reviewer command passes.', '<unit> [--reviewer <cmd>] [--as <worker>] [--kind human|agent|ci]', [{ name: '--reviewer', meaning: 'command that reviews the unit' }, AS, KIND]),
    row('work', 'accept-check', 'Check that every accepted unit still meets its Accept line.', ''),
    row('work', 'approve', 'Approve a unit as a human.', '<unit> [--as <worker>] [--kind human|agent|ci] [--remote <name>]', [AS, KIND, REMOTE]),
    row('work', 'escape', 'Record a defect that got past a stage.', '<unit> --merged-at step|plan|feature|product --found-at step|plan|feature|product', [{ name: '--merged-at', meaning: 'the stage the defect was merged at' }, { name: '--found-at', meaning: 'the stage it was found at' }]),
    row('work', 'grant', 'Grant a worker scope, spend, shapes, asks and data classes for a unit.', '<unit> --scope <tokens> --spend <n> --shapes <ids> --asks <mode> --data <classes> [--effects <list>] [--to <worker> --to-kind <kind>] [--parent <unit>] [--as <worker>]', [{ name: '--to', meaning: 'the worker the grant is for' }, { name: '--parent', meaning: 'the parent unit whose grant bounds this one' }, AS]),
    row('work', 'spend', 'Record spend against a unit\'s grant.', '<unit> <amount> [--as <worker>]', [AS]),
    row('work', 'grant-check', 'Check every grant against its parent and its spend.', ''),
    row('work', 'next', 'Pick the next unit a worker may claim.', '[--owner-kind human|agent|ci] [--has <tag,tag>] [--dry-run] [--as <worker>] [--remote <name>]', [{ name: '--owner-kind', meaning: 'only units owned by this kind' }, { name: '--has', meaning: 'capability tags the worker has' }, DRY, AS, REMOTE]),
    row('work', 'scope-check', 'Check that a diff stays inside the claimed unit\'s scope.', '[--base <ref>]', [{ name: '--base', meaning: 'compare against this ref' }]),
    row('work', 'park', 'Park a unit on a question for the owner.', '<unit> --ask <file> [--as <worker>]', [{ name: '--ask', meaning: 'file holding the question and options' }, AS]),
    row('work', 'asks', 'List open questions.', '[--mine] [--as <worker>] [--kind human|agent|ci]', [{ name: '--mine', meaning: 'only questions for the caller' }, AS, KIND]),
    row('work', 'answer', 'Answer an open question.', '<ask> <choice> [--as <worker>] [--kind human]', [AS, KIND]),
    row('work', 'request', 'Ask another unit for something.', '<unit> --to <unit> [--text <t>] [--park] [--as <worker>]', [{ name: '--to', meaning: 'the unit asked' }, { name: '--text', meaning: 'the request' }, { name: '--park', meaning: 'park this unit until it is answered' }, AS]),
    row('work', 'claim', 'Claim a unit for a worker.', '<unit> [--as <worker>] [--kind <kind>] [--remote <name>] [--issuer <worker> --issuer-kind <kind>] [--parent <unit>] [--accept-remote-ledger] [--unverified-clock]', [AS, KIND, REMOTE, { name: '--issuer', meaning: 'the worker that issued the claim' }, { name: '--issuer-kind', meaning: 'the issuer\'s kind' }, { name: '--parent', meaning: 'the parent unit' }, { name: '--accept-remote-ledger', meaning: 'trust the remote ledger as it is' }, { name: '--unverified-clock', meaning: 'skip the clock check' }]),
    row('work', 'heartbeat', 'Renew a claim\'s lease.', '<unit> [--as <worker>] [--kind <kind>] [--remote <name>]', [AS, KIND, REMOTE]),
    row('work', 'release', 'Release a claim.', '<unit> [--as <worker>] [--kind <kind>] [--remote <name>]', [AS, KIND, REMOTE]),
  ],
  pool: [
    row('pool', 'acquire', 'Take a free worktree slot for a branch or session.', '(--branch <name> | --session <id> | both) [--json]', [{ name: '--branch', meaning: 'branch the slot works on' }, { name: '--session', meaning: 'session id that owns the slot' }, JSON_F]),
    row('pool', 'release', 'Give a slot back.', '[<slot|number|branch>] [--expect <branch|->] [--force] [--backup]', [{ name: '--expect', meaning: 'the branch the slot must hold (- for none); a mismatch refuses, --force too' }, { name: '--force', meaning: 'release even with unsaved work' }, { name: '--backup', meaning: 'checkpoint unsaved work first' }]),
    row('pool', 'status', 'Show every slot and who holds it.', '[--mine [--session <id>]] [--json]', [{ name: '--mine', meaning: 'only the slots this session holds' }, { name: '--session', meaning: 'the session id for --mine' }, JSON_F]),
    row('pool', 'warm', 'Prepare free slots.', '[--sync]', [{ name: '--sync', meaning: 'bring slots up to date with the default branch' }]),
    row('pool', 'reap', 'Free slots whose owner is gone.', '[--sync] [--dry-run] [--json]', [{ name: '--sync', meaning: 'update freed slots' }, DRY, JSON_F]),
    row('pool', 'session', 'Show the slot of a session.', '<id>'),
    row('pool', 'name', 'Name the branch of a slot.', '<branch> [--slot <pool-NN>]', [{ name: '--slot', meaning: 'the slot to name' }]),
    row('pool', 'end-session', 'End a session and free its slot.', '<id> [--backup] [--marked]', [{ name: '--backup', meaning: 'checkpoint unsaved work first' }, { name: '--marked', meaning: 'only the slots a session end recorded (the hook runs this)' }]),
    row('pool', 'adopt', 'Bring an existing worktree into the pool.', '<path|slot> [--branch <name>] [--session <id>] [--free]', [{ name: '--branch', meaning: 'branch to record' }, { name: '--session', meaning: 'session id that owns the slot' }, { name: '--free', meaning: 'record a clean detached slot as free' }]),
    row('pool', 'remove', 'Remove a worktree from the pool.', '<path> [--force] [--backup]', [{ name: '--force', meaning: 'remove even with unsaved work' }, { name: '--backup', meaning: 'checkpoint unsaved work first' }]),
    row('pool', 'doctor', 'Check the pool for broken slots.', '[--dry-run]', [DRY]),
  ],
  worktree: [
    row('worktree', 'new', 'Create a worktree for a slug, or return the one that exists.', '<slug> [--branch <name>] [--from <ref>] [--session <id>]', [{ name: '--branch', meaning: 'branch name' }, { name: '--from', meaning: 'ref to branch from' }, { name: '--session', meaning: 'session id that owns the slot' }]),
    row('worktree', 'list', 'List worktrees.', '[--json]', [JSON_F]),
    row('worktree', 'clean', 'Remove worktrees whose branch is merged.', '[--dry-run]', [DRY]),
  ],
  checkpoint: [
    row('checkpoint', 'create', 'Save the working tree as a checkpoint ref.', '[--label <l>]', [{ name: '--label', meaning: 'name to find it by' }]),
    row('checkpoint', 'list', 'List checkpoints.', ''),
    row('checkpoint', 'restore', 'Restore a checkpoint.', '<ref-or-label> [--yes]', [{ name: '--yes', meaning: 'do not ask first' }]),
    row('checkpoint', 'prune', 'Delete old checkpoints.', '[--keep <n>]', [{ name: '--keep', meaning: 'how many to keep' }]),
  ],
  approvals: [
    row('approvals', 'list', 'List the approvals in force.', '[--json]', [JSON_F]),
    row('approvals', 'add', 'Approve one secret-using command.', '<secret-path> -- <command> [args...]'),
    row('approvals', 'allow', 'Allow a command shape.', '<shape>'),
    row('approvals', 'revoke', 'Revoke an approval by id or shape, or all of them.', '(<id> | <shape> | --all)', [{ name: '--all', meaning: 'revoke every approval' }]),
  ],
  measure: [
    row('measure', 'define', 'Define a meter from a file.', '<file>'),
    row('measure', 'read', 'Record a reading of a meter.', '<meter> [--value <v>] [--reader <name>]', [{ name: '--value', meaning: 'the value read' }, { name: '--reader', meaning: 'who or what read it' }]),
    row('measure', 'series', 'Show a meter\'s readings over time.', '<meter> [--json]', [JSON_F]),
    row('measure', 'due', 'List meters that are due a reading.', '[--now <iso>]', [{ name: '--now', meaning: 'treat this instant as now' }]),
    row('measure', 'expire', 'Expire meters past their window.', '[--now <iso>]', [{ name: '--now', meaning: 'treat this instant as now' }]),
  ],
  queue: [
    row('queue', 'enqueue', 'Put a pull request in the merge queue.', '[--pr <n>] [--check <command>] [--as <worker>]', [{ name: '--pr', meaning: 'pull request number' }, { name: '--check', meaning: 'command that must pass before merge' }, AS]),
    row('queue', 'run', 'Merge queued pull requests one at a time.', '[--once] [--native|--no-native] [--allow-no-ci] [--interval <s>] [--timeout <min>] [--as <worker>] [--kind <kind>]', [{ name: '--once', meaning: 'process one item and stop' }, { name: '--native', meaning: 'use the host\'s merge queue' }, { name: '--no-native', meaning: 'do not use the host\'s merge queue' }, { name: '--allow-no-ci', meaning: 'merge when the repository has no CI' }, { name: '--interval', meaning: 'seconds between polls' }, { name: '--timeout', meaning: 'minutes to wait for one item' }, AS, KIND]),
    row('queue', 'status', 'Show the queue.', ''),
  ],
  interview: [
    row('interview', 'next', 'Return the next question of a pack\'s interview.', '<pack-id> [--answers <file>] [--answers-from <file>] [--current] [--advanced] [--defaults [--risk <file>] [--budget <usd>] [--spent <usd>]] [--project <dir>]', [{ name: '--answers', meaning: 'answers given so far' }, { name: '--answers-from', meaning: 'seed answers from this file' }, { name: '--pack-file', meaning: 'read the pack from this file' }, { name: '--current', meaning: 'start from the project\'s current answers' }, { name: '--advanced', meaning: 'include advanced questions' }, { name: '--defaults', meaning: 'answer with the recommended defaults' }, { name: '--risk', meaning: 'risk file for the defaults' }, { name: '--budget', meaning: 'budget in USD' }, { name: '--spent', meaning: 'USD already spent' }, { name: '--project', meaning: 'project directory' }]),
    row('interview', 'validate', 'Check answers against a pack.', '<pack-id> [--answers <file>] [--project <dir>]', [{ name: '--answers', meaning: 'the answers to check' }, { name: '--project', meaning: 'project directory' }]),
  ],
  core: [
    row('core', 'update', 'Pull a kms core ref into this repository.', '<ref> --from <kms checkout>', [{ name: '--from', meaning: 'path of the kms checkout' }]),
    row('core', 'status', 'Show the pinned core ref.', ''),
  ],
  artifacts: [
    row('artifacts', 'index', 'Rebuild the artifact index.', ''),
    row('artifacts', 'assign', 'Assign ids to new artifacts.', '[<path>... | --all] [--base <ref>]', [{ name: '--all', meaning: 'every unassigned artifact' }, { name: '--base', meaning: 'compare against this ref' }]),
  ],
  operation: [
    row('operation', 'check', 'Check an operation document.', '[id]'),
    row('operation', 'status', 'Show an operation\'s state.', '[id]'),
  ],
};

// Rows of a verb whose first word is `sub`; the row matching the most of the given flags wins, a plain row is the fallback.
export function findRow(verb, sub, ...flags) {
  const rows = (SUBCOMMANDS[verb] ?? []).filter((r) => r.name.split(' ')[0] === sub);
  const hit = rows.filter((r) => r.name.split(' ').slice(1).every((f) => flags.includes(f))).sort((a, b) => b.name.length - a.name.length);
  return hit[0];
}

const mark = (r) => (r.status === 'deprecated' ? ` [deprecated -> ${r.replacedBy}]` : '');

export function listing(verb) {
  const pad = Math.max(...SUBCOMMANDS[verb].map((r) => r.name.length));
  return [`go-getter ${verb} <subcommand>`, ...SUBCOMMANDS[verb].map((r) => `  ${r.name.padEnd(pad)}  ${r.summary}${mark(r)}`), `\`go-getter ${verb} <subcommand> --help\` shows a subcommand's usage and flags.`].join('\n');
}

export function rowHelp(r, verb) {
  const lines = [`go-getter ${r.usage.startsWith(verb) ? r.usage : `${verb} ${r.usage}`}`, r.summary + mark(r)];
  if (r.flags.length) lines.push('', 'flags:', ...r.flags.map((f) => `  ${f.name}  ${f.meaning}`));
  return lines.join('\n');
}

export const helpJson = () => ({ verbs: SUBCOMMANDS });
export const isTabled = (verb) => Object.hasOwn(SUBCOMMANDS, verb);
