---
name: run-plan
description: Runs an approved plan from its State section to the next stop with one command, `go-getter plan run`, then stops with a short report. Use when asked to run, continue or resume a plan, e.g. "run the plan", "continue the run", "work through docs/plans/x.md", "resume from the State section".
---

Run the plan the person names (a path under `docs/plans`, optionally a branch). Read `../../shared/delegation.md` first; its rules bind your own inline work too.

A run has one entry point, `go-getter plan run [plan]`, and one act of authority: a person approved the plan's **start sheet** (`go-getter plan approve <plan>` prints and records it: allowed command shapes, long-lead owner actions, defaults, caps, `delivery`, `empty-run`). Nothing else widens a run. The caps and grants are the sheet's; you never pass `--grant`, never edit an `Approval` line (it is ignored), and never ask for a mode. Any actor may end a run with `go-getter plan stop [plan]`; it refuses a plan that is not the active run's.

Levels: `plan run` picks the step; you run one agent per cluster, as `go-getter plan wave` groups them; below that agent only read-only explorers. An agent never spawns a writing agent.

## Setup

1. `git fetch origin`. Pick the branch, first match: the argument; the `branch:` header line of the plan on the one non-default `origin/*` branch that holds the plan; the header on the default branch; else a new branch `<type>/<slug>` of the project's pattern, only if no commit touches the plan's State. Two or more candidates, or State commits and no branch: queue a `blocking` item listing them (`go-getter plan queue add --class blocking ...`) and stop as `owner`. Say which branch you chose.
2. Take a working directory with the project's `slot-tool` answer (`pool`: reuse the branch's slot, else acquire one; `worktree`: `go-getter worktree new`; `none`: the current checkout). A slot that is claimed is never taken. Merge `origin/<branch>` if it exists, else cut from the default branch; then merge the default branch. Only the branch's copy of the plan is state.
3. In the directory read the project instructions, the plan and its State section, the only resume point. If State is absent, `go-getter plan state` writes it. A plan with no `branch:` header gets one in the first commit.
4. Check free disk against `disk-floor-mb` before a build; below it, queue a `blocking` item and stop that work.
5. Long-lead owner actions are asked once, now: approving the start sheet is that ask for those it lists; ask only what it does not list. `plan run` runs a preflight when it opens the run and queues what it finds.

## Before spawning

`go-getter plan wave <plan>` prints the waves of the open steps: per wave its groups (one cluster each), each `inline` or `delegate`, with executor, model and `warm`. Never group steps by hand. A step under `held` is never spawned; `plan run` alone decides stops and the next step.

- Run a whole wave in one turn, up to the cap (5 agents by default): one agent per `delegate` group; an `inline` group is yours. Groups come from each step's `Run:` line. Delegate to the role its `Executor:` names, without naming a model, so that routing picks one (a `Data:` step differs: `../../shared/delegation.md`, Decide). Push, CI watches, dispatch and merge are always yours.
- `go-getter plan brief <step> <plan>` prints each brief as a shared head and the step's tail: paths, never pasted content. Add the slot and the tracking file. An agent role that writes already holds the head: send it the tail only.
- `warm` marks three or more groups with one head: spawn one warmer, then the rest after its first tool call.
- A writing agent's or reviewer's handoff is checked by `go-getter hook handoff-check`, by the hook only in the checkout that opened the run (`../../shared/delegation.md`, Parent): read the verdict line, never a transcript.
- A BLOCKED handoff gets a fresh agent with the original brief plus that handoff, at most 2 per task; then the task is queued and the rest goes on.

## Loop

1. `go-getter plan run`. It opens the run on the first call of an approved plan, and every later call returns the next step or `stop (<code>)` with its class and reason, exit 1.
2. On a step: follow the project's change workflow (`docs/skills/working-a-change.md` when the project has it; otherwise a `type/slug` branch, Conventional Commit subjects, one pull request per change). Write the failing check first; make the smallest change. Run only the tests of what you changed; the full suite runs once, at Finish or in CI. Commit with the project's `commit-subject` format and, when `attribution` is `trailers`, a body that says why and `Refs:` trailers. Push the code, then `go-getter plan finish-step <id> [plan]` (`--repo-dir <path>` when the step's `Repo` is another checkout): it runs the Check and, on green, marks the step, writes Progress and State, commits and pushes the plan; on red it prints the failing tail and writes nothing. So you push after every step: only pushed commits survive a reset or a cleared context.
3. A red check: fix the cause and record each failed fix with `go-getter plan attempt <step>`; two stop the step. A red whose cause is outside your diff: `go-getter plan attempt <step> --external "<cause>"`; do not fix it here and do not land. Never merge a red pull request.
4. Any change outside docs that no review step of the plan covers, or whose review step is not done when its pull request opens, gets a fresh read-only reviewer first. `go-getter plan review-packet <steps> [plan] --out <scratch dir>` writes the reviewer's files and names the depth (pass `--out`: agents may be denied the default directory). Hand over those paths only, withholding the author's account of the cause. A second round only after an important finding, on the change since the first: `--since <sha> --findings <file>`. The verdict goes in the pull request body: pass it in the `--why` of `go-getter pr` or `ship`, not with `gh pr edit`, which needs a person; for a pull request already open, put it in State and the report. Then, before the pull request, run the prep yourself, in this order: `go-getter:capture`, `go-getter:conform`, `go-getter:lint` (at a phase boundary), `go-getter:attribute` for the message and description. Fix what they find; never hand these to a person. On a branch with a `Data:` step, Data steps in `../../shared/delegation.md` says who may run the prep and the review, and you pass `--no-conform --no-review` to `pr` or `ship`.
5. Open the pull request at the unit the `delivery` answer names (`per-step`, `per-phase` default, `per-run`) with `go-getter ship`, which merges on green; under `landing` `pr-only` or `manual` use `go-getter pr`, which does the same and never merges (under `manual`, then stop as `owner`). Read CI with `ci-log`: `go-getter watch --until done -- <command>` for one final result. The same holds for any long command: no poll loop, and no `pgrep -f` on text your own command line holds. A plan that states `pr-only`, or leaves the merge to a person (an `Owner: human` step that merges), is opened with `go-getter pr` whatever the `landing` answer says, and never with `ship`, at Finish too. Under `per-run`, when only the owner's merge step is left, run `go-getter plan stop`, then `go-getter pr`: the hold applies only while a run is active.
6. A command shape the start sheet did not list is denied, never asked: it is queued and its step is skipped; carry on with `go-getter plan run`. Take another permitted route to the same end after a denial; never retry the same call or rephrase it to pass a pattern.
7. Then back to 1.

## Stops (never skip one, never take a later step instead)

Every stop has a class, named by what unblocks it, and a verdict:

- `owner` (WAITING-OWNER): a person's decision or action: `human-needed`, `plan-unapproved`, `spend-cap`, a blocking queue item, an unsafe branch. Unapproved: question-tool `plan approval-question`'s output, then `plan run`.
- `time` (WAITING-TIME): a step's `Window:` date or the run's timeout.
- `blocked` (BLOCKED): more agent work first: `needs-open`, `red-attempts`.
- `external` (WAITING-EXTERNAL): a party outside the diff: `external-red`.
- `continue` (CONTINUE): a fresh session: `phase` (a phase is done and a later one remains, once per boundary) and `context`. `context` is decided at a step boundary: by the session's measured size where the project set `context-tokens`, else by your own tool calls against `context-calls` (default 150); never by a change of area.

A ready step is never skipped by judgment: do it, or classify it with its cause. A step whose Done-when is a CI reading is pushed, watched, read, then continued. An empty run (nothing left to do) reports only; with `empty-run: note-pr` it commits a State note only onto a branch that already has an open pull request.

## Never ask mid-run

Never ask a question in the middle of a run and never end a progress message with one. Long-lead owner actions (an owner-only merge, a secret, a device) are asked once at the start (Setup); everything else waits for the next stop, deduplicated, blocking first. A question for the owner joins the queue: `go-getter plan queue add --class blocking|default|fyi --question ... [--option ...] [--recommend ...] [--proceeds ...]`. `blocking` stops the run as `owner`; `default` proceeds on the recommendation and records the alternative so the owner can reverse it; `fyi` informs. A question with a recommendation and a safe way to go on is `default`, never `blocking`. Owner questions are only: a product call, a reopened decision, a device check, a missing secret, an owner-only merge, low disk.

## At a stop

The queue (`go-getter plan queue list`) is asked once at a stop, each item as text first (question, recommendation, options, effect, what proceeds meanwhile) and then with the host's question tool, shaped as `../../shared/ask-protocol.md` says: blocking items first, each with its recommendation first and the effect of each option, at most four per call, looped until the queue is empty; `default` items last in one round with a keep-all-defaults option. An answer the person gives at the question tool you record yourself with `go-getter plan queue answer <id> <choice>`; never hand the person that command for an answer they already gave. Answered, continue the loop if it unblocks a step. No owner present: leave the queue in State and name it in the report. Hand over only gated actions, as approval requests, never a to-do list.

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

Parameters the project answers rather than you: `slot-tool`, `landing`, `ci-log`, `finish-checks`, `commit-subject`, `attribution`, `ci-repo-ask`, `disk-floor-mb`, `context-calls`, `context-tokens`, `delivery`, `empty-run`.
