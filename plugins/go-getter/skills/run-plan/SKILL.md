---
name: run-plan
description: Runs an approved plan from its State section to the next stop with one command, `go-getter plan run`, then stops with a short report. Use when asked to run, continue or resume a plan, e.g. "run the plan", "continue the run", "work through docs/plans/x.md", "resume from the State section".
---

Run the plan the person names (a path under `docs/plans`, optionally a branch). Read `../../shared/delegation.md` first; its rules bind your own inline work too.

A run has one entry point, `go-getter plan run [plan]`, and one act of authority: a person approved the plan's **start sheet** (`go-getter plan approve <plan>` prints and records it: the command shapes the run may use, the long-lead owner actions, the defaults to confirm, the caps, `delivery`, `empty-run`). Nothing else widens a run. The caps and grants are the sheet's; you never pass `--grant`, never edit an `Approval` line (it is ignored), and never ask for a mode: every run is as autonomous as the sheet allows. Any actor may end a run with `go-getter plan stop`.

## Setup

1. `git fetch origin`. Pick the branch, first match: the argument; the `branch:` header line of the plan on the one non-default `origin/*` branch that holds the plan; the header on the default branch; else a new branch `<type>/<slug>` of the project's pattern, only if no commit touches the plan's State. Two or more candidates, or State commits and no branch: queue a `blocking` item listing them (`go-getter plan queue add --class blocking ...`) and stop as `owner`. Say which branch you chose.
2. Take a working directory with the project's `slot-tool` answer (`pool`: reuse the branch's slot, else acquire one; `worktree`: `go-getter worktree new`; `none`: the current checkout). A slot that is claimed is never taken. Merge `origin/<branch>` if it exists, else cut from the default branch; then merge the default branch. Only the branch's copy of the plan is state.
3. In the directory read the project instructions, the plan and its State section, the only resume point. If State is absent, `go-getter plan state` writes it. A plan with no `branch:` header gets one in the first commit.
4. Check free disk against `disk-floor-mb` before a build; below it, queue a `blocking` item and stop that work.
5. Long-lead owner actions are asked once, now: approving the start sheet is that ask for those it lists; ask only what it does not list.

## Before spawning

Read the plan once, take the ready steps from `go-getter plan next --json <plan>` and build the wave. It lists at most 4; with a higher cap, count the `‖` steps in the file. Decide for each step whether it is inline or delegated (a step with `Data:` has its own rule in `../../shared/delegation.md`, Decide): inline when the brief plus the handoff cost more than the work, or when it needs context only you hold. Push, CI watches, dispatch and merge are always yours.

- Run a whole wave in one turn, up to the cap (3 agents by default). Merge clusters smaller than their own brief plus handoff. A step's `Run:` line gives its cluster, owned paths, executor and review. Delegate to the agent role its `Executor:` names, without naming a model, so that routing picks one (`../../shared/delegation.md`, Decide, which has the exception for a step with `Data:`).
- Each brief is a head, identical across a cluster, and a tail that differs per agent: paths, never pasted content.
- For three or more workers with one head, spawn one warmer first, then the rest once it has made a tool call (`../../shared/delegation.md`, Fork or fresh, which also sets the cache lifetime).
- Order clusters from most shared context to least and compact between them, not inside one. Accept the handoff as given; open its detail or an agent's output only when a claim fails or is contradicted, never a transcript.
- A BLOCKED handoff gets a fresh agent with the original brief plus that handoff, at most 2 per task; then the task is queued and the rest goes on. Escalate the model only up to the router's maximum, then to a person.

## Loop

1. `go-getter plan run`. It opens the run on the first call of an approved plan (an unapproved plan stops as `owner`, `plan-unapproved`), and every later call returns the next step or `stop (<code>)` with its class and reason, exit 1. `go-getter plan status` and `plan next --json` only read.
2. On a step: follow the project's change workflow (`docs/skills/working-a-change.md` when the project has it; otherwise a `type/slug` branch, Conventional Commit subjects, one pull request per change). Write the failing check first and see it fail for the stated reason; make the smallest change; run the step's Check. Commit with the project's `commit-subject` format and, when `attribution` is `trailers`, a body that says why and `Refs:` trailers (step 4 writes them). Mark the step done, run `go-getter plan state`, include both in the commit, and push after every step: only pushed commits survive a reset or a cleared context.
3. A red check: fix the cause and record each failed fix with `go-getter plan attempt <step>`; two stop the step. A red whose cause is outside your diff (a flaky test, a broken dependency, another change): `go-getter plan attempt <step> --external "<cause>"`; do not fix it here and do not land. Never merge a red pull request.
4. Any change outside docs that no review step of the plan covers, or whose review step is not done when its pull request opens, gets a fresh read-only reviewer first: that works from files only, withholding the author's account of the cause; its verdict goes in the pull request body: pass it in the `--why` of `go-getter pr` or `ship`, not with `gh pr edit`, which needs a person; for a pull request already open, put it in State and the report. Then, before the pull request, run the prep yourself, in this order: `go-getter:capture`, `go-getter:conform`, `go-getter:lint` (at a phase boundary), `go-getter:attribute` for the message and description. Fix what they find. These are never handed to a person. On a branch with a `Data:` step, who may run the prep and the review is set by Data steps in `../../shared/delegation.md`.
5. Open the pull request at the unit the `delivery` answer names (`per-step`, `per-phase` default, `per-run`) with `go-getter ship`, which merges on green; under `landing` `pr-only` or `manual` use `go-getter pr`, which does the same and never merges (under `manual`, then stop as `owner`). Before that unit either holds and says why. Land per the `landing` answer (`ship`, `pr-only`, `manual`). Read CI with `ci-log`: `go-getter watch --until done -- <command>` for one final result, never a polling loop of your own. The same holds for any long command: no poll loop, and no `pgrep -f` on text your own command line holds. A plan that states `pr-only`, or leaves the merge to a person (an `Owner: human` step that merges), is opened with `go-getter pr` whatever the `landing` answer says, and never with `ship`, at Finish too. When the branch holds a `Data:` step, pass `--no-conform --no-review` to `pr` or `ship`: their gates send the whole diff to a model nobody checked for that class, and the routed review stands in. Under `per-run`, when only the owner's merge step is left, run `go-getter plan stop`, then `go-getter pr`: the hold applies only while a run is active.
6. A command shape the start sheet did not list is denied, never asked: it is queued and its step is skipped; carry on with `go-getter plan run`. Take another permitted route to the same end after a denial; never retry the same call or rephrase it to pass a pattern.
7. Then back to 1.

## Stops (never skip one, never take a later step instead)

Every stop has a class, named by what unblocks it, and a verdict:

- `owner` (WAITING-OWNER): a person's decision or action: `human-needed`, `plan-unapproved`, `spend-cap`, a blocking queue item, an unsafe branch.
- `time` (WAITING-TIME): a step's `Window:` date or the run's timeout.
- `blocked` (BLOCKED): more agent work first: `needs-open`, `red-attempts`.
- `external` (WAITING-EXTERNAL): a party outside the diff: `external-red`.
- `continue` (CONTINUE): a fresh session: `phase` (a phase is done and a later one remains, once per boundary) and `context` (the project's `context-calls` limit, default 150, counted by the hook from your own tool calls, never from a change of area).

A ready step is never skipped by judgment: do it, or classify it with its cause. A step whose Done-when is a CI reading is pushed, watched, read, then continued. An empty run (nothing left to do) reports only; with `empty-run: note-pr` it commits a State note only onto a branch that already has an open pull request.

## Never ask mid-run

Never ask a question in the middle of a run and never end a progress message with one. Long-lead owner actions (an owner-only merge, a secret, a device) are asked once at the start (Setup); everything else waits for the next stop, deduplicated, blocking first. A question for the owner joins the queue: `go-getter plan queue add --class blocking|default|fyi --question ... [--option ...] [--recommend ...] [--proceeds ...]`. `blocking` stops the run as `owner`; `default` proceeds on the recommendation and records the alternative so the owner can reverse it; `fyi` informs. A question with a recommendation and a safe way to go on is `default`, never `blocking` (the CLI files it as `default` when both are given). Owner questions are only: a product call, a reopened decision, a device check, a missing secret, an owner-only merge, low disk.

## At a stop

The queue is asked once at a stop, each item as text first (question, recommendation, options, effect, what proceeds meanwhile) and then with the host's question tool, shaped as `../../shared/ask-protocol.md` says: blocking items first, each with its recommendation first and the effect of each option, at most four per call, looped until the queue is empty; `default` items last in one round with a keep-all-defaults option. Ask every open blocking item in one pass (`go-getter plan queue list` shows them all). An answer the person gives at the question tool you record yourself with `go-getter plan queue answer <id> <choice>` (the hook allows it once per question asked); never hand the person that command for an answer they already gave. Answered, continue the loop if it unblocks a step. No owner present: leave the queue in State and name it in the report. Hand over only gated actions, as approval requests, never a to-do list.

## Finish

1. Run the project's `finish-checks` (`step-check`: the changed steps' Checks; `step-and-suite`: also the full test command), then the docs and plan checks the project names.
2. Merge the default branch, push, open or update the one pull request, then `go-getter plan state` with: done, proven, open, owner, and the exact first step of the next session; commit and push.
3. Watch CI as in the Loop; fix. Land only a green pull request, per `landing`.
4. Clean up what the run created (see `../../shared/delegation.md`). Read `go-getter pool status --mine` and release each listed slot under its lease name (`go-getter pool release <slot> --expect <branch>`) once its work is pushed; a slot with unsaved or unpushed work stays and is named in the report. A slot taken after the report belongs to the session: close it with the same check before the session answers "done". Then `go-getter plan stop` if the range is finished. No process or open port of the run remains.

## Report (at most 20 lines)

- `verdict:` DONE (every step done), CONTINUE (`phase` or `context`), WAITING-TIME <date>, WAITING-OWNER <actions>, WAITING-EXTERNAL <cause>, BLOCKED <cause>; join two that hold with `+`.
- `stopped by:` the class and first cause.
- `deviations:` each "wanted X, got Y, because Z", else `none`.
- `next:` agent-ready steps; owner actions (where, lead time); time-gated (date); blocked (on what); then the command to continue: `go-getter plan run <plan>`.
- `evidence:` pull request link and CI state; each claim `verified at <sha> by <command>` or `not re-run since <sha>`; each failure new or pre-existing, with proof.
- `agents:` which spawns were warmers and which siblings, cache tokens read against written (or `not visible`), review verdicts and what was done about each.
- `slots:` each slot of `pool status --mine` released, or kept with the reason.
- `owner:` the queue's section, removed items, free disk.
- Meter: `asks: <n> (<avoidable>/<necessary>), interruptions: <n>, queued: <n>, steps: <n>, proven: <n named scenarios>`. After it, the project's ledger line, if the project defines one.

Parameters the project answers rather than you: `slot-tool`, `landing`, `ci-log`, `finish-checks`, `commit-subject`, `attribution`, `ci-repo-ask` (`detect` reads the repository from the git remote; `ask` queues the question once), `disk-floor-mb`, `context-calls`, `delivery`, `empty-run`.
