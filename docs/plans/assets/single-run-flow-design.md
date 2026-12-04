# One flow for executing a plan: design note

Status: accepted with decision `draft-single-run-flow` (2026-12-02). Not a decision itself; the decision record and the plan follow it. Inventory and sources: the session that produced this note (files read: `compiler/src/{plan,plan-stale,hook,ship,watch,worktree}.mjs`, `runs/*`, `commands/{plan,run}.mjs`, fact 0043, decisions 0130, 0164, 0168, 0186, `draft-plan-autonomy`; termenbox `/run-plan` and `delegate-to-subagents` at develop `8bbe5cd1`).

## Aim

Three ways to run a plan (manual `plan` loop, `plan --auto` / `run`, termenbox `/run-plan`) become one: `go-getter plan next` in a loop, one skill (`run-plan`, delegation included, a verb like the other skills; nothing in the name implies a non-autonomous mode), one report. Autonomy is a property of the run record. HITL is resolved once, in advance, in batch; nothing asks mid-run. There is no manual mode (amendment 2026-12-04 of the decision): `plan next` always acts as a run, and a plan that is not approved stops as `owner` naming the one act that approves it. Ceremony is deleted, not merged.

## State machine

`idle` -> `started` (start sheet approved) -> `running` (loop below) -> `stopped(class)` -> `ended` (report). A stopped run may continue in a new session from the State section; `ended` is final.

Loop: read the plan from the run's branch (after merging the default branch; refuse on a dirty tree, a conflict or a failed fetch) -> `plan next` -> do the step, run its Check, commit, push -> at a phase boundary open the PR (per `delivery`) -> repeat. `plan next` returns a step or a stop.

Who may end a run: the run, by reaching a stop and writing its report; the timeout; any person or agent with `plan stop`. Ending only removes authority, so it needs no person-only rule (fact 0043 row 12 changes).

## Stop classes (by what unblocks the run)

| Class | Unblocked by | Codes | Verdict |
|---|---|---|---|
| `owner` | a person | `human-needed` (`Human:`, `Owner: human`, `Class: plan`), `plan-unapproved`, `spend-cap`, low disk, branch ambiguity, a guardrail denial of an irreversible action | WAITING-OWNER |
| `time` | the clock | `window` (new `Window: <ISO date>`), run timeout | WAITING-TIME |
| `blocked` | more agent work | `needs-open`, `red-attempts` | BLOCKED |
| `external` | a party outside the diff | `external-red` (new), missing dependency | WAITING-EXTERNAL |
| `continue` | a fresh session | context (about 150 of the parent's own tool calls, counted by the hook in the run record; never by area change), phase boundary | CONTINUE |

`external-red`: a red check whose cause is outside the diff. Record cause and options in State; do not fix out of scope; do not land. `repeated-denial` is no stop: a denied shape becomes a queue item and its steps are skipped.

## Owner queue and the start sheet

Items carry a class: `blocking` (stops as `owner`), `default` (proceed on the recommendation, record it and the alternative, reverse at the next ask), `fyi`. Asked once at a stop, blocking first, with a recommendation each. This extends 0168 from per-unit parking to the run.

The **start sheet** is the one up-front act, replacing `plan approve` + `--grant` + the up-front `run-grants` list as separate steps: plan hash, command shapes (the `run-grants` default plus what the steps imply; a step may add `Grants:`), long-lead owner actions (owner-only merge, secret), `default` decisions to confirm, caps (spend, timeout), `delivery`, `empty-run`. An unforeseen shape is denied, queued and skipped; meter `unforeseen grants per run` should reach 0.

## Synthesis: what each flow contributes and where it lands

| From | Rule | Lands in |
|---|---|---|
| run | approval binding, caps, grants | start sheet |
| run | run record, stop codes, attempt counter | code, `plan next`, classes above |
| run | capture, conform, lint (at a phase boundary), attribute before a PR | skill, once per PR (per `delivery`), by the agent, never handed to a person |
| /run-plan | State as the only resume point | generated State section |
| /run-plan | branch: argument, then plan header `branch:`, then a new branch; ambiguity or State commits without a branch is a `blocking` item | skill setup; `owner` stop |
| /run-plan | stop classes, context stop in the parent's own calls | classes table |
| /run-plan | owner queue, ask once at a stop, never ask mid-run | queue section |
| /run-plan | push after every step | loop |
| /run-plan | delegation: budget 40/60, 12-line handoff fields, at most 2 respawns, cold read-only reviewer, warm cache with one worker | `run-plan/delegation.md` |
| /run-plan | 20-line report: verdict, stopped by, deviations ("wanted X, got Y, because Z"), next, evidence, agents, owner, meter | report, generated where the record has it |
| /run-plan | disk floor, benchmarks only on a CI runner, slot tool, landing, CI log, Finish checks | project answers |
| /ship-fixes | nothing | out of scope |

## Rules that close the seen defects

1. Stale plan: merge default, read, or refuse (never read from default alone: it re-lists steps the branch finished).
2. `plan next` prints the exact form `go-getter watch --until done -- <command>` for a CI wait.
3. Gate: `plan next` excludes steps with `Human:`/`Owner: human` and returns `owner` or, for `Window:`, `time` with the date.
4. `external-red`, above.
5. Empty run: report only; a State note is committed only onto a branch with an open PR (answer `empty-run`: `none` | `note-pr`, default `none`).
6. Slots: acquire never takes a slot listed as claimed; take another or stop as `owner`. `worktree new` refuses an existing worktree that is claimed.
7. Queue-before-ask: the merged flow adds no question the queue would batch. Meter: asks, interruptions, queued, steps, proven.

## Parameters (project answers, one recommended default each)

Slot tool, landing command, CI-log command, Finish checks, disk floor, commit subject format, attribution, ci-repo ask, `delivery` (`per-step` | `per-phase` default | `per-run`), `empty-run`. Read like `run-grants`. Delegation is a section of the one skill (`run-plan/delegation.md`, loaded on demand, so the skill stays short), ported from termenbox's `delegate-to-subagents` in host-neutral wording (guardrail `neutral-source-has-no-host-specific-language`) and reusing `delegations-are-routed`, `handoff-has-brief-result-evidence`, `reviewer-read-only` and `go-getter route`. Its numbers (budget 40/60, 12-line handoff, 2 respawns, agent cap) are project answers with these defaults; termenbox sets 3 agents, go-getter's 0156 sets 10. Termenbox keeps its own file until it adopts `run-plan`.

## Migration (pointers first, deletion last)

1. Slice 1: `plan next` reads the run's branch; class mapping in code. Additive.
2. `Window:` and `Human:` gates in `plan next`.
3. `plan next` always acts as a run: it uses the run record, or opens one from the project's answers when the plan is approved, or stops as `owner` (`plan-unapproved`); `--auto` and `run` stay as spellings.
4. Start sheet; `plan approve` becomes its one act.
5. Queue, generated State, `delivery`, `empty-run`, slot refusal, parameter answers.
6. New skill `run-plan` (loop, stops, queue, report; delegation as its `delegation.md`) replaces `autonomous-run`; `autonomous-run` becomes a one-line pointer to it, and `working-a-change` points to it.
7. Release with deprecation notices.
8. A later release deletes `run`, `--auto` and the `autonomous-run` pointer.

## What breaks for projects on the old commands

- Hooks and docs naming `go-getter run` and `--auto` work until step 8; INSTALLING text changes at step 7.
- `plan next` stops listing `Human:` steps and may refuse a dirty tree or a conflicting merge.
- The pre-tool hook no longer treats `plan stop` as person-only; denial counters become queue items.
- Default delivery changes from per-step (0164) to per-phase: a new decision supersedes 0164 for plans.
- The `autonomous-run` skill name goes (pointer for one release); hosts regenerate their files with `go-getter apply`.

## Decided after review, still to verify

- Whether a go-getter grant stops the host's own classifier from prompting again: needs a test on a real host.
- Phase boundary: the end of a `## Phase N` heading (decided; no new syntax).
- Context count: hook counter with a prose fallback (decided); per-host hook support is checked in plan step S12.

## Not decided

- Whether a go-getter grant stops the host's own classifier from prompting again (plan step S12).
