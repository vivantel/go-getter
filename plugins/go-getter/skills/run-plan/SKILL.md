---
name: run-plan
description: Runs an approved plan from its State section to the next stop with one command, `go-getter plan run`, then stops with a short report. Use when asked to run, continue or resume a plan, e.g. "run the plan", "continue the run", "work through docs/plans/x.md", "resume from the State section".
---

Run the plan the person names (path under `docs/plans`, optionally a branch). First read `../../shared/delegation.md`: it binds your inline work too.

**Authority.** One entry point, `go-getter plan run [plan]`; one act: a person approved the plan's **start sheet** (`go-getter plan approve <plan>` prints and records it: allowed command shapes, long-lead owner actions, defaults, caps, `delivery`, `empty-run`). Nothing else widens a run. Caps and grants are the sheet's: never pass `--grant`, edit an `Approval` line (ignored) or ask for a mode. Anyone may end a run with `go-getter plan stop [plan]`; it refuses a plan that is not the active run's.

**Levels.** `plan run` picks the step; you run one agent per cluster, as `go-getter plan wave` groups them; below an agent only read-only explorers: it never spawns a writing agent.

## Setup

1. `git fetch origin`. Branch, first match: the argument; the `branch:` header of the plan on the one non-default `origin/*` branch holding it; that header on the default branch; else a new branch `<type>/<slug>` of the project's pattern, only if no commit touches the plan's State. Two or more candidates, or State commits and no branch: queue a `blocking` item listing them (`go-getter plan queue add --class blocking ...`) and stop as `owner`. Name the branch chosen.
2. Working directory per `slot-tool` (`pool`: the branch's slot, else acquire; `worktree`: `go-getter worktree new`; `none`: the current checkout). Never take a claimed slot. Merge `origin/<branch>` if it exists, else cut from the default branch; then merge the default branch. Only the branch's copy of the plan is state.
3. There read the project instructions, the plan and its State, the only resume point (absent: `go-getter plan state` writes it). Add a missing `branch:` header in the first commit.
4. Before a build check free disk; below `disk-floor-mb` queue `blocking` and stop that work.
5. Ask long-lead owner actions (owner-only merge, secret, device) once, at the start: approving the sheet asks those it lists; ask only the rest. `plan run` opens with a preflight that queues what it finds.

## Before spawning

`go-getter plan wave <plan>` prints the open steps' waves: groups (one cluster each), `inline` or `delegate`, with executor, model and `warm`. Never group by hand. A step under `held` is never spawned; `plan run` alone decides stops and the next step.

- A whole wave in one turn, up to the cap (`max-concurrent`, default 5): one agent per `delegate` group; `inline` groups are yours. Groups come from each step's `Run:` line. Delegate to its `Executor:` role without naming a model, so routing picks (a `Data:` step differs: `../../shared/delegation.md`, Data steps). Push, CI watches, dispatch and merge are always yours.
- `go-getter plan brief <step> <plan>` prints a shared head and the step's tail: paths, never pasted content. Add slot and tracking file. A writing role holds the head: send it the tail only.
- `warm` (three or more groups, one head): spawn one warmer, the rest after its first tool call.
- A writing agent's or reviewer's handoff is checked by `go-getter hook handoff-check`, by the hook only in the checkout that opened the run (`../../shared/delegation.md`, Parent): read the verdict line, never a transcript.
- BLOCKED handoff: a fresh agent with the brief plus that handoff, at most 2 per task; then queue the task and go on.

## Loop

1. `go-getter plan run`: the first call on an approved plan opens the run; every later call returns the next step, or `stop (<code>)` with class and reason, exit 1.
2. On a step follow the project's change workflow (`docs/skills/working-a-change.md`; absent: `type/slug` branch, Conventional Commits, one pull request per change). Failing check first; smallest change. Test only what you changed; the full suite runs once, at Finish or in CI. Commit in `commit-subject` format; with `attribution` `trailers`, a body saying why plus `Refs:`. Push, then `go-getter plan finish-step <id> [plan]` (`--repo-dir <path>` when the step's `Repo` is elsewhere): it runs the Check; on green it marks the step, writes Progress and State, commits and pushes the plan; on red it prints the failing tail and writes nothing. Push after every step: only pushed work survives a reset or cleared context.
3. Red check: fix the cause; record each failed fix with `go-getter plan attempt <step>` (two stop the step). Cause outside your diff: `--external "<cause>"`; don't fix it here, don't land. Never merge red.
4. A change outside docs gets a fresh read-only reviewer first when no review step covers it, or that review step is not done when its pull request opens: `go-getter plan review-packet <steps> [plan] --out <scratch dir>`, hand over those paths only, withholding your account of the cause (details: `../../shared/delegation.md`, Review). A second round only after an important finding, on the change since the first: `--since <sha> --findings <file>`. Put the verdict in the pull request body (`--why` of `go-getter pr`/`ship`, not `gh pr edit`, which needs a person); an existing pull request: in State and the report.
5. Before the pull request run the prep yourself, in order: `go-getter:capture`, `go-getter:conform`, `go-getter:lint` (at a phase boundary), `go-getter:attribute` (message, description). Fix what they find; never hand these runs to a person. Prep and review of a `Data:` step's branch: Data steps in `../../shared/delegation.md`; pass `--no-conform --no-review` to `pr` or `ship`.
6. Open the pull request at the `delivery` unit (`per-step`, `per-phase` default, `per-run`) with `go-getter ship` (merges on green). Under `landing` `pr-only`/`manual` use `go-getter pr` (the same, but never merges; under `manual` then stop as `owner`). A plan that states `pr-only`, or leaves the merge to a person (an `Owner: human` step that merges), is opened with `go-getter pr` whatever `landing` says, and never with `ship`, at Finish too. Under `per-run` with only the owner's merge left: `go-getter plan stop`, then `go-getter pr` (the hold applies only while a run is active).
7. Long commands, CI included (read with `ci-log`): `go-getter watch --until done -- <command>` for one final result; no poll loop, no `pgrep -f` matching your own command line.
8. A shape not on the start sheet is denied, never asked: it is queued and its step skipped; continue with `plan run`. After a denial take another permitted route to the same end; never retry or rephrase to pass a pattern.
9. Back to 1.

## Stops (never skip one or take a later step instead)

Class = what unblocks it; verdict in brackets.

- `owner` (WAITING-OWNER): a person: `human-needed`, `plan-unapproved`, `spend-cap`, blocking queue item, unsafe branch. Unapproved: question-tool `plan approval-question`'s output, then `plan run`.
- `time` (WAITING-TIME): a step's `Window:` date or the run's timeout.
- `blocked` (BLOCKED): more agent work first: `needs-open`, `red-attempts`.
- `external` (WAITING-EXTERNAL): outside the diff: `external-red`.
- `continue` (CONTINUE): fresh session: `phase` (a phase done, a later one left; once per boundary) or `context`, decided at a step boundary by measured size where `context-tokens` is set, else your own tool calls against `context-calls` (default 150); never by a change of area.

Never skip a ready step by judgment: do it, or classify it with its cause. A CI-reading Done-when: push, watch, read, continue. An empty run (nothing left) reports only; `empty-run: note-pr` commits a State note only on a branch with an open pull request.

## Never ask mid-run

Never ask a question mid-run or end a progress message with one. Long-lead actions are asked at the start (Setup); everything else waits for the next stop, deduplicated, blocking first. Owner questions (only: product call, reopened decision, device check, missing secret, owner-only merge, low disk) join the queue: `go-getter plan queue add --class blocking|default|fyi --question ... [--option ...] [--recommend ...] [--proceeds ...]`. `blocking` stops as `owner`; `default` proceeds on the recommendation and records the alternative so the owner can reverse it; `fyi` informs. Recommendation plus a safe way on = `default`, never `blocking`.

## At a stop

The queue (`go-getter plan queue list`) is asked once at a stop: each item as text first (question, recommendation, options, effect, what proceeds meanwhile), then the host's question tool, shaped per `../../shared/ask-protocol.md`: blocking first, recommendation first with each option's effect, at most four per call, until empty; `default` items last, one round with a keep-all-defaults option. An answer given at the question tool you record yourself (`go-getter plan queue answer <id> <choice>`); never hand the person that command for an answer they gave. Continue the loop if an answer unblocks a step. No owner present: leave the queue in State, name it in the report. Hand over only gated actions, as approval requests, never a to-do list.

## Finish

1. Run `finish-checks` (`step-check`: changed steps' Checks; `step-and-suite`: plus full tests), then the project's docs and plan checks.
2. Merge the default branch, push, open or update the one pull request; `go-getter plan state` with done, proven, open, owner and the next session's exact first step; commit, push.
3. Watch CI as in Loop 7 and fix; land only green, per `landing`.
4. Clean up (`../../shared/delegation.md`, Cleanup). From `go-getter pool status --mine` release each listed slot under its lease name (`go-getter pool release <slot> --expect <branch>`) once pushed; keep and report one with unsaved or unpushed work. A slot taken after the report belongs to the session: close it with the same check before the session answers "done". `go-getter plan stop` if the range is finished. No process or open port of the run remains.

## Report (at most 20 lines)

- `verdict:` DONE (all steps), CONTINUE (`phase`|`context`), WAITING-TIME <date>, WAITING-OWNER <actions>, WAITING-EXTERNAL <cause>, BLOCKED <cause>; join with `+`.
- `stopped by:` class, first cause.
- `deviations:` "wanted X, got Y, because Z", else `none`.
- `next:` agent-ready steps; owner actions (where, lead time); time-gated (date); blocked (on what); the command to continue: `go-getter plan run <plan>`.
- `evidence:` pull request, CI state; each claim `verified at <sha> by <command>` or `not re-run since <sha>`; each failure new or pre-existing, with proof.
- `agents:` warmers and siblings, cache tokens read vs written (or `not visible`), review verdicts and what was done about each.
- `slots:` each slot of `pool status --mine` released, or kept with why.
- `owner:` the queue's section, removed items, free disk.
- Meter: `asks: <n> (<avoidable>/<necessary>), interruptions: <n>, queued: <n>, steps: <n>, proven: <n named scenarios>`, then the project's ledger line, if any.

Project answers, not yours: `slot-tool`, `landing`, `ci-log`, `finish-checks`, `commit-subject`, `attribution`, `ci-repo-ask`, `disk-floor-mb`, `context-calls`, `context-tokens`, `delivery`, `empty-run`.
