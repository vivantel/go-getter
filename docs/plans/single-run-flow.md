# One flow for running a plan — plan

**Status legend**: `[ ]` pending | `[~]` in progress | `[x]` done | `[!]` blocked | `[>]` moved to another plan. Update a step's marker in place as you work; re-reading this file alone must tell any session what remains. Step fields as in `docs/plans/archive/v0.2-agent-core-hardening.md` (decision 0069). `‖` marks steps that can run in parallel.

**Goal**: one entry point (`plan run`, owner decision of 2026-12-06; `plan next` and the other spellings become deprecated aliases), one skill (`run-plan`), five stop classes, human decisions settled once on a start sheet.

Read first: the design `docs/plans/assets/single-run-flow-design.md` and the decision `draft-single-run-flow`. Every implementation step is a test that fails on the current code for the stated reason and passes after; never edit a test to pass. Issues are created with `go-getter plan issue` after a person approves each write (AGENTS.md), so no step carries an `Issue:` yet.

## Phase 1 — Slice 1: the loop reads the right plan and speaks in classes

### S0 Accept the decision — [x]
Class: plan · Needs: none
Do: the owner accepts `draft-single-run-flow` and the design note.
Done-when: the decision's status is `active` with `accepted-by`.
Result 2026-12-02 · accepted as written; phase boundary is the `## Phase N` heading; context count is a hook counter with a prose fallback.

### S1 A run reads the plan from its own branch — [x]
Class: implement · Effort: medium · Needs: S0 · Check: `node --test compiler/test/plan-next-branch.test.mjs`
Scope: `compiler/src/plan-stale.mjs`, `compiler/src/commands/run.mjs`, `compiler/test/plan-next-branch.test.mjs`
Do: before `plan next` reads the plan in a run, fetch, merge `origin/<default>` into the current branch, then read the working copy. Refuse (exit 1, named cause) on a conflict, a dirty tree or a failed fetch. Today a behind branch only prints a warning (`staleWarning`) and `nextInRun` has no check.
Done-when: with a checkout behind origin whose default marks step 1.1 done, the test fails before (1.1 listed ready) and passes after (1.1 not listed; the merge is in the branch); a conflicting plan edit, a dirty tree and an unreachable remote each refuse.

### S2 Stop codes map to the five classes — [x]
Class: implement · Effort: low · Needs: S0 · Check: `node --test compiler/test/stop-classes.test.mjs`
Scope: `compiler/src/runs/next.mjs`, `compiler/src/runs/report.mjs`, `compiler/test/stop-classes.test.mjs`
Do: add one table code -> class (`owner`: human-needed, plan-unapproved, spend-cap; `time`: window, timeout; `blocked`: needs-open, red-attempts; `external`: external-red; `continue`: context, phase). Every stop carries `class`; the report prints the verdict from it. `repeated-denial` is removed from the stops (S7 queues it).
Done-when: the test fails before (no `class` on a stop) and passes after: every code of the table yields its class, an unmapped code fails the test, and no code appears in two classes.

## Phase 2 — Gates and the missing stop
Progress 2026-12-02 · go-getter · feat/run-stop-classes · done: `STOP_CLASSES`, `STOP_VERDICTS` and `classOf` in `runs/next.mjs`; every stop from `nextInRun` carries `class`; the report prints `**Verdict:**` from it; `stop-classes.test.mjs` (4 tests, unmapped code throws, no code in two classes) · deviation: `repeated-denial` stays as an `owner` stop until S7, because removing it now would let a step retry a denied call with no stop; S7 removes it · next: S3.


### S3 A gated step is not ready — [x]
Class: implement · Effort: medium · Needs: S2 · Check: `node --test compiler/test/plan-gates.test.mjs`
Scope: `compiler/src/plan.mjs`, `compiler/src/commands/plan.mjs`, `compiler/test/plan-gates.test.mjs`
Do: accept a `Window:` field (ISO date) in the parser; `plan next` skips a step with `Human:` or `Owner: human` and returns an `owner` stop, and a step whose `Window` is in the future returns a `time` stop with the date. Today `nextSteps` lists them as ready.
Done-when: the test fails before (all three listed ready) and passes after (owner stop for the first two, time stop with the date for the third; a past window is ready; an unknown field value is still a parse problem).
Progress 2026-12-04 · go-getter · feat/gated-step-not-ready · done: `Window:` parses (ISO date, else a parse problem); `stepGate` and `nextStops` in `plan.mjs`; `plan next` no longer lists a `Human:`, `Owner: human` or future-`Window` step, and with nothing else ready prints or returns `{ stop, stops }` (`owner` or `time` class, the date in `until`); a run stops with code `window` on a future date; the file source and the list summary now carry `human`, `owner` and `window` (they were dropped before, so the gate could not see them through `plan next`); `plan-gates.test.mjs` (6 tests), and `plan-unit.test.mjs` no longer expects an `Owner: human` step to be offered · changed output: `plan next --json` with only gated steps ready returns an object with `stop`, where it returned an empty array · next: S4.


### S4 External red has a stop, and CI watch has its exact form — [x]
Class: implement · Effort: medium · Needs: S2 · Check: `node --test compiler/test/external-red.test.mjs`
Scope: `compiler/src/runs/next.mjs`, `compiler/src/runs/record.mjs`, `compiler/src/commands/plan.mjs`, `compiler/test/external-red.test.mjs`
Do: `plan attempt <id> --external "<cause>"` records a red check whose cause is outside the diff; `plan next` then returns `external-red` (class `external`) with the cause, counting no fix attempt. `plan next` output names `go-getter watch --until done -- <command>` for a CI wait.
Done-when: the test fails before (an unknown flag; no stop) and passes after: an external record stops the run with the cause, two ordinary attempts still give `red-attempts`, and the watch form is printed.
Progress 2026-12-04 · go-getter · feat/external-red-stop · done: `plan attempt <id> --external "<cause>"` records the cause (one line, 200 characters, in the run record, no fix attempt counted); `run next` then stops as `external-red` (class `external`) naming the cause, and a co-dispatched step with a recorded cause is skipped; `plan next` and `run next` print `go-getter watch --until done -- <command>`; the `autonomous-run` skill lists the stop; `external-red.test.mjs` (4 tests) · limit: the record is per step and is not cleared by a later attempt; a person ends the run or edits the step, S6 will turn it into a queue item · next: S5.


### S4b Subcommand table and generated help — [x]
Class: implement · Effort: medium · Needs: S4 · Check: `node --test compiler/test/subcommand-table.test.mjs`
Scope: `compiler/src/command-table.mjs`, `compiler/src/subcommand-table.mjs` (new), `compiler/bin/go-getter.mjs`, `compiler/src/commands/plan.mjs`, `compiler/src/commands/work.mjs`, `compiler/src/commands/pool.mjs`, `compiler/src/commands/queue.mjs`, `compiler/src/commands/worktree.mjs`, `compiler/src/commands/checkpoint.mjs`, `compiler/src/commands/approvals.mjs`, `compiler/src/commands/measure.mjs`, `compiler/test/subcommand-table.test.mjs`
Do: every verb with subcommands (the ones above and any other whose usage line lists `a|b|c`) gets one row per subcommand: `name`, one-sentence `summary`, `usage`, `flags` (name, value, meaning), `status` (`current` or `deprecated`, a deprecated row names `replacedBy`). Single-purpose verbs keep their one row. Help is generated from the table and from nothing else: `go-getter <verb>` with no subcommand lists them one per line with a `[deprecated -> <replacedBy>]` mark, `go-getter <verb> <sub> --help` prints that row, `go-getter help --json` prints the whole table. No behaviour change.
Done-when: the test fails before (no per-subcommand help, no table) and passes after: every dispatch case in a listed module has a row and every row has a case, every flag a module reads is listed, every `replacedBy` names an existing row, `plan` and `work` print their subcommand lists, and `help --json` parses.
Decision: owner, 2026-12-06: table for multi-subcommand verbs only; the single entry point is named `plan run`.
Progress 2026-12-06 · go-getter · feat/subcommand-table · done: `compiler/src/subcommand-table.mjs` has a row per subcommand (summary, usage, flags, status) for 13 verbs (plan, run, work, pool, worktree, checkpoint, approvals, measure, queue, interview, core, artifacts, operation); `go-getter <verb>` lists them and exits 2, `<verb> --help` lists them and exits 0, `<verb> <sub> --help` prints one row, `help --json` prints all; `run *` rows are marked deprecated; `subcommand-table.test.mjs` (9 tests, red before) keeps rows, each module's usage line and the flags it reads in agreement; the test found two modules whose usage line omitted a working subcommand (`work approve`, `approvals release`), both added · limit: a bare verb no longer prints the module's own usage line (it prints the table's listing; the module line still shows on a bad call) · next: S5 adds `plan run` as a row and marks `plan next`, `plan next --auto`, `plan start --auto` deprecated with `replacedBy: plan run`.

### S5 The run record decides autonomy — [x]
Class: implement · Effort: high · Needs: S1, S3, S4, S4b · Check: `node --test compiler/test/plan-next-record.test.mjs`
Scope: `compiler/src/commands/plan.mjs`, `compiler/src/commands/run.mjs`, `compiler/src/runs/next.mjs`, `compiler/src/subcommand-table.mjs`, `compiler/test/plan-next-record.test.mjs`
Do: add `plan run [plan]` as the one acting verb (a row in S4b's table; owner, 2026-12-06). It always acts as a run (decision amendment 2026-12-04): with a run record it applies the caps, grants and counted stops; with none and an approved plan it opens a record from the project's answers; with none and an unapproved plan it stops as `owner` (`plan-unapproved`) naming the approval act. The manual listing is only `plan status` and `plan next --json`, which never start or advance a run. `plan next`, `plan next --auto`, `plan start --auto` and `run *` call the same function, are rows with `status: deprecated` and `replacedBy: plan run`, and print the notice from the table. The first call on an approved plan starts the run with no further prompt (approval is the guard).
Done-when: the test fails before (no `plan run`; plain `plan next` ignores the record's stops and lists steps) and passes after: the same plan gives the record's stop with a record, opens a record and returns the step when approved, stops as `owner` with `plan-unapproved` when not; the deprecated spellings behave as `plan run` apart from the notice; `plan status` and `plan next --json` start nothing.
Progress 2026-12-06 · go-getter · feat/plan-run · done: `plan run [plan] [--through N] [--hours H] [--grant <id>]... [--json]` is the one acting verb (`runs/open.mjs` holds `openRun` and `advanceRun`, moved out of `run.mjs`): with a record it applies the stops, with none and an approved plan it opens one and returns the step, with none and an unapproved plan it stops as `owner` (`plan-unapproved`, naming `go-getter plan approve`); plain `plan next`, `plan next --auto`, `plan start --auto` and `run *` call it or open the same record and print `deprecated, use go-getter plan run`; `plan status` and `plan next --json` start nothing; the hook treats `plan run` and plain `plan next` as a run start when no run is active (a named, store-approved plan, no `--grant`) and as a continue when one is; `plan-next-record.test.mjs` (6 tests, red before) · changed on purpose: plain `plan next` no longer prints the step list or the all-plans view (use `plan next --json` for one plan or `plan status` for all), so 8 tests that read the list now use `plan next --json` or `plan status`, and the old notice text of `run *` changed · limits: the `autonomous-run`, `roadmap` and `refactor-plan` skills still name `plan next` and `plan next --auto` (they work, with the notice; S13 rewrites them); `plan start --auto` opens a record but does not advance it · next: S6 (the queue and State section), S7 (the start sheet); S13 for the skills.

## Phase 3 — Decide once, ask once

### S6 The queue and a generated State section — [x]
Class: implement · Effort: high · Needs: S5 · Check: `node --test compiler/test/run-queue-state.test.mjs`
Scope: `compiler/src/runs/queue.mjs` (new), `compiler/src/runs/state.mjs` (new), `compiler/src/commands/plan.mjs`, `compiler/test/run-queue-state.test.mjs`
Do: `plan queue add|list` records items `blocking`, `default` or `fyi` (id, question, options, recommendation, proceeds-meanwhile) in the run record; `plan state` writes the State section from the markers, the record and the issue state, leaving open gaps and the next step to the agent. A `default` item does not stop; a `blocking` one stops as `owner`.
Done-when: the test fails before (no verbs) and passes after: the three classes behave as stated, items are deduplicated, and State regenerates identically from the same inputs.
Progress 2026-12-06 · go-getter · feat/run-queue-state · done: `plan queue add --class blocking|default|fyi --question <q> [--option]... [--recommend] [--proceeds] [--step] [--id]`, `plan queue list [--json]` and `plan queue answer <id> <choice>` keep items in the run record (`runs/queue.mjs`; ids default to a hash of class and question, so a repeat is deduplicated; a `default` item needs a recommendation); an unanswered `blocking` item stops `plan run` as `human-needed` (class `owner`) naming the item and its recommendation, `default` and `fyi` never stop; `plan state [plan] [--check]` writes a `## State` section between two marker lines from the step markers, the run record (last stop, attempts, outside-the-diff causes) and the issue state, regenerates identically from the same inputs, and leaves the agent's `Open gaps:` and `Next:` lines alone; the hook refuses an agent's `plan queue answer`; `run-queue-state.test.mjs` (4 tests, red before) · added beyond the text: `answer` (without it a blocking item could never end) and `plan state --check` · limits: the queue lives only while a run is active (it goes with the record to `last`), so an item still open when a run ends is shown in the State section of that run only; the State section is appended at the end of the plan the first time · next: S7 (the start sheet, queued denials), S8.

### S7 The start sheet and queued denials — [x]
Class: implement · Effort: high · Needs: S6 · Check: `node --test compiler/test/start-sheet.test.mjs`
Scope: `compiler/src/plan-approval.mjs`, `compiler/src/runs/shapes.mjs`, `compiler/src/hook.mjs`, `compiler/src/commands/plan.mjs`, `compiler/test/start-sheet.test.mjs`
Do: `plan approve` prints and records one sheet (plan hash, shapes, long-lead actions, defaults, caps, `delivery`, `empty-run`); approving it is the one act that starts a run. A shape the sheet did not list is denied, queued as an item and its steps skipped; a second denial of it no longer stops the run. The always-human set stays denied. Any actor may end a run.
Done-when: the test fails before (separate `approve`, `--grant`, person-only `stop`; a repeated denial stops the run) and passes after: one approval starts the run, an unforeseen shape becomes a queue item and the run continues with other steps, the always-human set is still refused, and an agent's `plan stop` is allowed.
Progress 2026-12-06 · go-getter · feat/start-sheet · done: `plan approve` prints and records one start sheet with the approval (`runs/sheet.mjs`: command shapes = the `run-grants` answer plus each step's new `Grants:` line, long-lead owner actions = steps with `Human:`, `Owner: human` or `Class: plan`, defaults to confirm = `**Default**:` header lines, caps, `delivery` (default `per-phase`), `empty-run` (default `none`)); `plan run` opens the run with the sheet's shapes and hours, so no `--grant` is needed (a person's `--grant` still replaces them); a step's `Grants:` joins the approval hash only when present, so earlier approvals stay current; inside a run a shape the sheet did not list is denied (never asked), queued once as a `default` item recommending `skip` with its `shape`, and the step that needed it is skipped (`counters.skipped`), so `plan run` goes on with another step and reports the skipped ones at the end; `plan queue answer <id> grant` adds the shape and brings the step back; `repeated-denial` is gone as a stop code (denial counts stay in the record for the report); an agent may end a run (`plan stop`, `run end`); the always-human set still denies; `start-sheet.test.mjs` (5 tests, red before) · changed on purpose: 8 tests that encoded the person-only stop or the repeated-denial stop (stop-classes, run-stops, run-record, run-start-approved, store-hardening, plan-autonomy, run-limits-style hook lists) · limits: approval does not itself open the run, the first `plan run` does (no second act); `delivery` and `empty-run` are read with defaults until S8 adds the answers; a plan approved before sheets existed has no sheet and falls back to the `run-grants` answer · next: S8 (empty run and delivery answers), S10 (termenbox parameters), S11 (phase and context stops).

### S8 Empty run and delivery answers — [x]
Class: implement · Effort: medium · Needs: S6 · Check: `node --test compiler/test/empty-run.test.mjs`
Scope: `compiler/src/runs/report.mjs`, `compiler/src/ship.mjs`, `templates/` (pack answers), `compiler/test/empty-run.test.mjs`
Do: add the answers `empty-run` (`none` default, `note-pr`) and `delivery` (`per-step`, `per-phase` default, `per-run`) with a recommended option each. A run with nothing to do reports only and commits a State note only onto a branch with an open PR; `ship` opens the PR at the unit the answer names.
Done-when: the test fails before (an empty run opens a PR; no answers) and passes after for each value of both answers.
Progress 2026-12-07 · go-getter · feat/run-answers · done: the answers `delivery` (`per-step`, `per-phase` default, `per-run`) and `empty-run` (`none` default, `note-pr`) are in the hitl pack (pack 0.9.0, one recommended option each, golden updated) and read by `runs/params.mjs`; `plan run` on a plan with nothing left reports `nothing to do` and exits 0, opens no record and no pull request, and with `note-pr` writes and commits the State note only onto a branch whose pull request is open (`runs/delivery.mjs`); `go-getter ship` and `go-getter pr` hold inside a run until the unit the answer names is complete (`deliveryHold`: per-step never, per-phase until the phase of the latest finished step is done, per-run until the range is; a step skipped for a missing shape or red outside the diff is not waited for) and say why; `empty-run.test.mjs` (4 tests, red before) · limits: a held `ship` commits and pushes nothing itself, the loop's push stays the skill's job (S13) · next: S11.

### S9 A claimed slot is never taken — [x]
Class: implement · Effort: low · Needs: S0 · Check: `node --test compiler/test/worktree-claimed.test.mjs`
Scope: `compiler/src/worktree.mjs`, `compiler/test/worktree-claimed.test.mjs`
Do: `worktree new` for a branch whose worktree is dirty or has unpushed commits refuses and names the slot; the caller takes another slot or stops as `owner`. Needs the Node 26 fix of branch `fix/worktree-lock-rmdir` to run here.
Done-when: the test fails before (the dirty worktree is returned as `existing`) and passes after (refusal naming the slot; a clean one is still reused).
Progress 2026-12-04 · go-getter · feat/claimed-slot-never-taken · done: in pool mode `worktree new` for a branch whose claimed slot holds changed files or unpushed commits refuses with code `WORKTREE_CLAIMED`, naming the slot and the way out (continue there if it is yours, take another branch, or stop and ask the owner); a clean claimed slot is still returned as existing; `worktree-claimed.test.mjs` (3 tests); the Node 26 lock fix the step names is already on master (the lock moved to `pool/lock.mjs`) · limit: only pool mode; without the pool `worktree new` still returns an existing worktree of the same directory and branch · next: S4.


### S10 The termenbox parameters become project answers — [x]
Class: implement · Effort: medium · Needs: S8 · Check: `node --test compiler/test/run-parameters.test.mjs`
Scope: `templates/` (pack questions), `compiler/src/runs/params.mjs` (new), `compiler/test/run-parameters.test.mjs`
Do: answers for slot tool, landing, CI log read, Finish checks, disk floor, commit subject format, attribution and the ci-repo ask, each with one recommended option (guardrail `pack-questions-have-a-recommended-default`), read the way `run-grants` is.
Done-when: the test fails before (unknown answers) and passes after: each answer is read with its default, and `go-getter-init` lists each with exactly one recommended option.
Progress 2026-12-07 · go-getter · feat/run-answers · done: ten answers in the hitl pack, each with one recommended option that is the code's default and a generated decision (`slot-tool` pool, `landing` ship, `ci-log` watch, `finish-checks` step-check, `commit-subject` conventional, `attribution` trailers, `ci-repo-ask` detect, `disk-floor-mb` 2048 beside `delivery` and `empty-run`); `runs/params.mjs` reads them like `run-grants` and falls back to the default for an unknown value; `run-parameters.test.mjs` (3 tests, red before) checks the defaults, the reading, and that the pack and the code agree and `check packs` passes · limits: the skill (S13) is what acts on `slot-tool`, `landing`, `ci-log`, `finish-checks`, `commit-subject`, `attribution`, `ci-repo-ask` and `disk-floor-mb`; the code reads them and prints them on the start sheet only for `delivery` and `empty-run` · next: S11, S13.

## Phase 4 — Skill, notice, deletion

### S11 The phase stop and the context stop — [x]
Class: implement · Effort: medium · Needs: S6 · Check: `node --test compiler/test/continue-stops.test.mjs`
Scope: `compiler/src/runs/next.mjs`, `compiler/src/hook.mjs`, `compiler/src/runs/record.mjs`, `compiler/test/continue-stops.test.mjs`
Do: `plan next` returns a `continue` stop (code `phase`) when the last step of a `## Phase N` heading is done and steps of a later phase remain; the pre-tool hook counts the parent's own tool calls in the run record, and `plan next` returns `continue` (code `context`) at 150 (a project answer). A change of area is never a reason.
Done-when: the test fails before (neither code exists) and passes after: the phase stop fires once per boundary and not mid-phase, the counter ignores subagent calls and survives compaction, and the count is read from the record.
Progress 2026-12-07 · go-getter · feat/continue-stops · done: `plan run` returns a `continue` stop with code `phase` when a `## Phase N` that had steps in the run is complete (done, moved, skipped for a shape or red outside the diff) and a later phase still has steps to do, once per boundary (`run.phaseStops`), never for a phase finished before the run began or for the last phase; the pre-tool hook counts the parent's own tool calls in the run record (`counters.calls`; a payload with `agent_id`, `agent_type`, `subagent_id` or `isSidechain` is a subagent's and is not counted; the count lives in the record, so a resumed or compacted session adds to it), and `plan run` returns `continue` with code `context` at the project's `context-calls` answer (default 150, new hitl answer, decision 0237), after which a fresh count starts (`counters.callsBase`); `continue-stops.test.mjs` (3 tests, red before) · limits: whether each host's payload really names a subagent is S12's check, until then a host that does not is counted as the parent (the stop comes sooner, never later); the phase stop needs `## Phase` headings · next: S13 (the skill), then S14 (the release).

### S12 Host checks on a real host — [ ]
Class: explore · Needs: S7, S11 · Human: a person runs the checks on a real host
Do: (1) grant a shape on the start sheet and observe whether the host's own permission classifier prompts again; (2) check that the hook payload lets the counter tell the parent's calls from a subagent's.
Done-when: both results, per host, are a fact, and the decision is corrected where it claims otherwise.

### S13 The `run-plan` skill — [ ]
Class: implement · Effort: high · Needs: S6, S7, S8, S10 · Check: `node --test compiler/test/run-plan-skill.test.mjs`
Scope: `skills/run-plan/`, `plugins/go-getter/skills/run-plan/`, `skills/autonomous-run/`, `docs/skills/working-a-change.md`, `compiler/test/run-plan-skill.test.mjs`
Do: write `run-plan` (loop, stops, queue, State, delivery, 20-line report with the meter line) and `delegation.md` ported from termenbox's `delegate-to-subagents` in host-neutral wording; `autonomous-run` becomes a one-line pointer. Diff the termenbox skill against decisions 0156 and 0031 and the guardrails first and record what is already covered.
Done-when: the test fails before (no skill) and passes after: the skill and `delegation.md` exist, name no host or host tool, contain each rule of the design's synthesis table, and the pointer resolves; `go-getter check neutral` passes.

### S14 Deprecation release — [ ]
Class: implement · Effort: low · Needs: S5, S13 · Human: the owner releases; releases, tags and publishing are a person's act
Check: `node --test compiler/test/run-deprecation.test.mjs`
Do: notices on `run`, `--auto` and the `autonomous-run` pointer; INSTALLING text; the changelog entry via `go-getter:changelog`.
Done-when: the test fails before (no notice on `--auto`) and passes after; the release is cut by a person.

### S15 Delete the old surfaces — [ ]
Class: implement · Effort: low · Needs: S14 · Human: runs a release after S14
Check: `node --test compiler/test/run-removed.test.mjs`
Do: delete `commands/run.mjs`, the `--auto` spelling and the `autonomous-run` pointer, with their tests.
Done-when: the test fails before (the commands exist) and passes after; `go-getter check` passes.
