# Delegation: decide, brief, budget, hand off, review

For runs that use other agents (`run-plan` runs a plan, `roadmap` lays one out). Host-neutral: use a host's own setting (turn cap, cache lifetime) where it has one. These rules and numbers are defaults; the last section says how a project changes them.

## Decide

1. For a plan `go-getter plan wave [plan]` decides: per wave its groups (one agent each), `inline` or `delegate`, and `warm`. A step under `held` is never spawned; `go-getter plan run` alone decides stops and the next step. Other work is inline when brief plus handoff cost more than the work, or it needs context only you hold.
2. One agent per cluster (shared files or context). You do shared, lock and generated files first.
3. Agents at once: 5 by default (the `max-concurrent` answer overrides), reviewers and warmers included, each with its own slot and build cache directory, logged in a tracking file. You acquire slots and name them in briefs. Never start an agent that waits on another.
4. Serial resources (push, CI run, merge) are yours alone. Agents prepare; they never push, never wait on CI and never spawn a writing agent; below them only read-only explorers. Watch with `go-getter watch --until done`.
5. Delegate to the step class's role (a plan's `Executor:`) without naming a model, so a routing hook picks it; an explicit model skips routing. A reviewer's model is in Review. If no hook routes, pass the `delegateModel` of `go-getter route --class <class> --host <host>`. When it answers `action: human`, spawn nothing and queue the step for the owner (without `Data:` it may be done inline). When it says cost-routing is not adopted: delegate without a model, except queue a `Data:` step for the owner. `general`, or a role the host lacks: a general agent routed by class. Escalate with `go-getter route --escalate --class <class> --from <tier> --attempts <escalations so far> --host <host> [--data-class <class>]` (that flag for `Data:`), pass its `delegateModel`; escalate only up to the router's maximum, then queue it for the owner. `Data:` steps follow the next section, not the hook.

## Data steps

No model reads a `Data:` step's content (files, diff, output quoting them) unless it is among the `options` of `go-getter route --class <class> --data-class <class> --host <host>`. A branch takes its highest `Data:`.

- Delegate: the hook does not see the step, so `Data:` is always routed with that command and `--data-class`; pass its `delegateModel`. None, or a null `delegateModel`: spawn nothing, queue for the owner.
- Inline: a `Data:` step inline only when your own model is among those `options`.
- Review: run `go-getter route --class review --data-class <class> --host <host>` and pass its `delegateModel`; none, or null, means spawn nothing and queue for the owner.
- Your reading: `go-getter:conform` and `go-getter:attribute` read the diff, so run them only when your model is among the `options`. Else the routed reviewer also checks conformance, title and `--why` come from the handoffs, and you redirect the diff to its scratch file unread.
- Open the pull request with `--no-conform --no-review` (those gates run on an unchecked model); the routed review stands in.

## Brief

`go-getter plan brief <step> [plan]` prints a head (Read, Budget, Stop-if, Return), a separator, the step's tail. The head is identical for all steps of a plan. Writing roles' generated definitions hold it: send them the tail only; other workers get the whole brief; a reviewer gets the Review section instead. Paths, never pasted content.

Budget: 40 tool calls; write `Budget: 60 tool calls` in the tail for a compiled-language build. Add `Slot:` to the tail. A brief with a heavy task and no Limits is incomplete: add them. For work that is no plan step fill this tail, `none` when empty:

```
Goal: <one sentence>
Done-when: <a command and its expected result>
Own: <the paths it may write>
Slot: <the slot and the tracking file>
Known: <proven and ruled out, with file:line>
Checks: <the narrowest command per owned area>
Limits: <for a heavy task, never `none`: minimum available memory, minimum free disk, most heavy tasks at once>
```

## Conduct

- Grep, then read ranges; batch independent calls; pipe output through tail or grep.
- Failing check first, seen failing for the stated reason; for a bug fix revert the fix once to see the check fail again. Never skip a check that proves a scenario; no sleep-based waits in new tests.
- Run only the area's checks (the full suite once, at the end or in CI). Rerun a suspected flake once, then report.
- Fix at the layer owning the fact: no workaround, guard or display-layer patch. Fix same-state siblings inside Own; report those outside.
- Reusing a slot for an existing branch: check branch, clean tree, no unpushed commits, then merge or reset to the remote. Never push to the default branch or force-push.
- Smallest diff inside Own. Never edit a requirement, test or check to make it pass; a scenario contradicting a decision is a recorded gap. Invent no secrets, sources or decisions.
- At budget with a failing check: commit what passes where allowed, list uncommitted files, hand off. Never wait on a timer.
- Log each resource at creation (temp file, build cache directory, container, volume, image, port, background shell, monitor, watch, scheduled job, background agent); dispose of yours before handing off.
- Owner-only decision: stop that task, continue the other clusters, hand off BLOCKED with a question.

## Handoff

At most 12 lines, one field per line as `field: value`, `none` when empty, result first; no recap or narration, and no log or diff inline. Detail goes in the `detail` file.

- result: DONE | PARTIAL (some Done-when met) | BLOCKED, reason in at most 10 words; a fallback or changed approach as `wanted X, got Y`
- proven: `command=exit` per check
- failing: command, file:line, one-line error
- ruled out: one clause each
- files: paths changed
- commits: shas
- calls: used/budget
- leftovers: shells, monitors, watches, jobs, slots as `path@HEAD sha`
- hand-resolved: files with hand-resolved conflicts, or none
- question: (BLOCKED only) id, options, recommendation, what proceeds meanwhile
- detail: a path or none
- next: the one thing to try

## Parent

- In a run a host hook checks a writing role's or reviewer's handoff (other roles answer freely), only in the checkout that opened the run: missing `result`, `proven` or `next`, or over 12 lines (reviewer 15), is returned once where the host can, then accepted with a warning. `go-getter hook handoff-check --agent <id>` prints the verdict line and the saved text's path. From another checkout or slot, or a host that checks nothing, nothing is checked or saved: read the handoff itself and apply the same limits.
- Accept `proven` lines. Read `detail` or the saved text only when a claim fails or is contradicted, never transcripts. Re-run one command only for a claim the next step rests on.
- Respawn: a fresh agent, the brief plus the last handoff, nothing else, in the handoff's slot only if its HEAD equals the handoff's sha. At most 2 respawns per task, then BLOCKED (brief or design is wrong): queue it, continue the rest.
- Owner questions go to the run's queue (`go-getter plan queue add`), never to the owner mid-run.

## Fork or fresh

- Fork only after compacting to the plan, its State and one cluster's context; else fresh agents.
- `warm` = three or more delegated groups of a wave share executor and model: spawn one warmer in the background first and, after its first tool call the rest in one turn (up to the cap, within the host's cache lifetime; queue any agents beyond the cap). Warmer and siblings share model, effort, tools and instructions, so the prefix is byte-identical; keep the warmer working until they start.
- Compact between clusters, not inside one.
- Cache lifetime per brief, not per role: 1 hour (where offered) if any gap between the worker's requests is over 5 minutes (build, test, wait), else 5 minutes. Unknown counts as 5 minutes.

## Review

Required for a hand-resolved merge and any change outside docs, inline work included (`Data:`: see Data steps). A reviewer is fresh, read-only (read, search, list; no shell, so it works from files), never a fork or the author.

`go-getter plan review-packet <steps> [plan] --out <scratch dir>` writes the files the reviewer reads: `spec.md`, `diff.patch`, `rules.md` (applicable guardrails and decisions). Pass `--out`: the default under `.go-getter/state/` may be denied. Give the reviewer those paths only; withhold your cause and conclusion. It names the depth: `light`/`standard` one reviewer, on the `delegateModel` of `go-getter route --class review --depth standard --host <host>` (medium tier); `deep` (large diff, or `Data:`) 3 reviewers on disjoint slices at once, then one cross-slice pass. Hand-resolved merge: give the squash diff and the combined diff, after checking mechanically that no added line holds a conflict marker and the file list equals the union of the pull requests' lists.

Ask, with file:line: does it do what the spec says and nothing else; siblings left; conflicts with decisions and guardrails; empty, resume and reconnect cases; tests that pass with the change removed (you check that one). Reply `PASS | NOTES | BLOCK`, then `file:line, important|nit, finding`, at most 15 lines. A second round only after an `important` finding (high or mid): one respawn fixes it, a new reviewer reads the change since the first round with the earlier findings (`--since <sha> --findings <file>`). A second BLOCK leaves the task BLOCKED. The verdict goes in the pull request body via `--why` of `go-getter pr` or `ship`, not `gh pr edit`; no verdict word counts as NOTES.

## Resources

Before a heavy task (build, test run, container start) check free disk, memory and load against the brief's Limits and the processor count. With one heavy task allowed, the holder writes `heavy: <agent>` in the tracking file and removes it when done. Over a limit: remove this run's own directories, do lighter work first (never sleep); nothing left: queue `blocking`, stop that task. Work the project assigns to CI goes to CI.

## Context

`go-getter plan run` returns `context` at a step boundary: measured size where `context-tokens` is set, else your own tool calls since the last fresh start against `context-calls` (default 150); never a change of area. A session kept alive across a known short wait (a watch) may send one cheap request every cache lifetime minus two minutes; never for workers or a session that may not resume.

## Cleanup

The creator disposes of its own resources. Before your report, dispose of everything the tracking file still lists: remove temp files, build cache directories, containers, volumes, images; stop every background shell, monitor, watch, scheduled wakeup or job and background agent; release slots after pushing their work (agents never push: you do), found with `go-getter pool status --mine`, not memory: a slot taken after the report still belongs to the session and is closed by the same check before it answers "done". A BLOCKED group never pushed: keep its diff files, reset to the remote, release (release refuses unsaved work; force only on the owner's word). No process or port of the run remains. Remove nothing unlisted, keep the slot's primary build cache, never touch another session's resources. Report what remains and why.

## What stays with the project

What differs per project is an answer or project artifact, never an edit here.

| Project-specific | Default | Override |
| --- | --- | --- |
| Agent cap | 5 | `max-concurrent` |
| Guardrail names and bounds | none assumed | `docs/guardrails/`, binding over this file |
| Slots | `go-getter pool` | `slot-tool` |
| Merge path | per `landing` | `landing` (`ship`, `pr-only`, `manual`) |
| CI log | `go-getter watch` | `ci-log` (`watch`, `run-log`) |
| Report ledger line | none | project instructions name the command |
| Roles and models | roster role for the class, router's model | roster decision, cost-routing answers, routing hook |
| Context limit | 150 calls | `context-calls` or `context-tokens` |
| Disk floor | 2048 MB | `disk-floor-mb` |

Tool-call budgets, handoff length, respawn limit and review reply length have no answer of their own; a project states another number in its instructions.
