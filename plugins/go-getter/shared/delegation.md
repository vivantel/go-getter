# Delegation: decide, brief, budget, hand off, review

Rules for a run that uses other agents, read by `run-plan` when it runs a plan and by `roadmap` when it lays one out. They are host-neutral; where a host has a setting for one (a turn cap, a cache lifetime), use it, and where it has none the rule is yours to keep. The numbers are defaults; the last section says how a project changes each. Concurrency is 3 by default and the `max-concurrent` answer overrides it (the answer of decision 0156); the budgets of 40 and 60 tool calls and the 12-line handoff are this skill's defaults.

## Decide

1. Work inline when the brief plus the handoff cost more than the work, or it needs context only you hold. Delegate noisy work only when the handoff is cheaper, and delegate parallel and independent-review work.
2. One agent per cluster (shared files or context). Clusters own disjoint paths; you do shared, lock and generated files first. Merge a cluster whose work is smaller than its own brief plus handoff.
3. At most 3 agents at once by default (the `max-concurrent` answer overrides), reviewers and warmers included, each in its own slot and its own build cache directory, logged in a tracking file; you acquire the slots and name them in the brief. Longest chain first; never start one that waits on another.
4. A serial resource (push, CI run, merge) has one user: you. Agents prepare; they never push, never wait on CI and never spawn agents. Start watches with `go-getter watch --until done`.
5. Executor and model: delegate to the agent role of the step's class (a plan's `Executor:`), without naming a model, so that a routing hook picks it; an explicit model skips that routing. If no hook routes, pass the `delegateModel` of `go-getter route --class <class> --host <host>`. When it answers `action: human`, spawn nothing and queue the step for the owner (a step without `Data:` may still be done inline). When it says cost-routing is not adopted, delegate without a model for a step without `Data:`, and queue a `Data:` step for the owner. `general`, or a role the host does not have, is a general agent routed by the step's class. Escalate with `go-getter route --escalate --class <class> --from <tier> --attempts <escalations made so far> --host <host> [--data-class <class>]` (the last for a `Data:` step) and pass its `delegateModel`; escalate only up to the router's maximum, then queue it for the owner. A step with `Data:` follows Data steps below instead of the hook.

## Data steps

No model reads the content of a `Data:` step (its files, its diff, output quoting them) unless it is among the `options` of `go-getter route --class <class> --data-class <class> --host <host>`. The highest `Data:` on a branch counts for the whole branch.

- Delegating a `Data:` step: a hook does not see the step, so always run that command with `--data-class` and pass its `delegateModel`. No `delegateModel`, or a null `delegateModel`, means spawn nothing and queue the step for the owner.
- Inline: do a `Data:` step inline only when your own model is among those `options`.
- Review: run `go-getter route --class review --data-class <class> --host <host>` and pass its `delegateModel`, with the same answer for none.
- Your own reading: `go-getter:conform` and `go-getter:attribute` read the diff, so run them yourself only when your model is among the `options`. Otherwise the routed reviewer also checks conformance, the title and `--why` come from the handoffs, and you write the diff to its scratch file by redirect without reading it.
- Pull request gates: open it with `--no-conform --no-review`, since those gates run on a model not checked for the class; the routed review stands in.

## Brief

Fields in order, for workers; a reviewer gets the Review section instead. Paths, never pasted content. The head is byte-identical across a cluster; the tail differs.

- Head. Read: this file's Conduct, Handoff, Resources and Cleanup, plus the paths it reads. Budget: 40 tool calls, 60 if it builds a compiled language. Stop-if: an owner-only decision, an irreversible or outward action, a guardrail or hook denial, a fix needing a file outside Own, no repro for a bug. Return: the handoff.
- Tail. Goal: one sentence. Done-when: a command and its expected result. Own: the paths it may write. Slot and tracking file. Known: proven and ruled out, with file:line. Checks: the narrowest command per owned area. Limits: for a heavy task, the minimum available memory, the minimum free disk and the most heavy tasks at once; a brief with a heavy task and no Limits is incomplete.

Fill in this template, every label, `none` when empty:

```
Read: <this file's Conduct, Handoff, Resources and Cleanup, plus the paths it reads>
Budget: <40 tool calls, 60 if it builds a compiled language>
Stop-if: <an owner-only decision, an irreversible or outward action, a guardrail or hook denial, a fix needing a file outside Own, no repro for a bug>
Return: the handoff, at most 12 lines, fields: result, proven, failing, ruled out, files, commits, calls, leftovers, hand-resolved, question, detail, next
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
- The failing check first, seen failing for the stated reason. For a bug fix, revert the fix once to see the check fail again. Never skip a check that proves a scenario; no sleep-based waits in new tests.
- Run only the area's checks; the full suite is CI's. A suspected flake is rerun once, then reported.
- Fix at the layer that owns the fact; no workaround, guard or display-layer patch. Fix siblings of the same state inside Own; report those outside.
- A slot reused for an existing branch: check the branch, a clean tree and no unpushed commits, then merge or reset to the remote branch. Never push to the default branch, never force-push.
- Smallest diff inside Own. Never edit a requirement, test or check to make it pass; a scenario that contradicts a decision is a recorded gap. Invent no secrets, sources or decisions.
- At budget with a failing check: commit what passes where allowed, list uncommitted files, hand off. Never wait on a timer.
- Log each resource when created (temp file, build cache directory, container, volume, image, port, background shell, monitor, watch, scheduled job, background agent) and dispose of your own before handing off.
- An owner-only decision: stop that task, continue the other clusters, hand off BLOCKED with a question.

## Handoff

At most 12 lines, `field: value`, `none` when empty, result first; no recap, narration, log or diff inline. Detail goes in a file named in `detail`.

- result: DONE | PARTIAL (some Done-when met) | BLOCKED, the reason in at most 10 words; a fallback or changed approach as `wanted X, got Y`
- proven: `command=exit` per check
- failing: command, file:line, one-line error
- ruled out: one clause each
- files, commits, calls: used/budget, leftovers (shells, monitors, watches, jobs, slots as `path@HEAD sha`)
- hand-resolved: files whose merge conflict was resolved by hand, or none
- question: (BLOCKED only) id, options, recommendation, what proceeds meanwhile
- detail: a path or none; next: the one thing to try

## Parent

- Accept `proven` lines. Read `detail` or an agent's output only when a claim fails or is contradicted, never transcripts. Re-run one command only for a claim the next step rests on. A handoff missing `result`, `proven` or `next`, or not in the field format, is BLOCKED; length over 12 lines alone is a note.
- Respawn: a fresh agent, the original brief plus the last handoff, nothing else, in the handoff's slot only if its HEAD equals the handoff's sha. At most 2 respawns per task, then the task is BLOCKED (the brief or the design is wrong): continue the rest and queue it.
- Owner questions go to the run's queue (`go-getter plan queue add`), never to the owner mid-run.
- Tests by tier: a worker runs its scenarios' tests; you run, per wave, those plus the full tests of the one changed package; CI runs the rest.

## Fork or fresh

- Fork only after compacting yourself to the plan, its State and one cluster's context. Otherwise use fresh agents with the brief head.
- Three or more workers sharing a head: spawn one warmer in the background first; after its first tool call (the cache is written) spawn the rest in one turn, up to the cap and inside the host's cache lifetime, queueing any beyond it. A warmer and its siblings share one model, effort, tool set and instruction file, so the prefix is byte-identical; keep the warmer working until they have started. Fewer than three: spawn all at once.
- Order clusters from most shared context to least. Compact between clusters, not inside one.
- Choose the cache lifetime per brief, not per role: 1 hour where the host offers it and any gap between the worker's requests is over 5 minutes (a build, a test, a wait), else 5 minutes. An unknown lifetime counts as 5 minutes.

## Review

Required for a hand-resolved merge and for any change outside docs, inline work included. A `Data:` step is reviewed as Data steps says. A large diff is read by 3 reviewers in disjoint slices at once, then by one cross-slice pass. A reviewer is fresh, read-only (read, search, list; no shell, so it works from files), never a fork and never the author. Give it files only: the symptom or spec, the diff in a scratch file, the rule files to read; withhold your cause and conclusion. For a hand-resolved merge give two diffs, the squash diff and the combined diff, and check mechanically first that no added line holds a conflict marker and the file list equals the union of the pull requests' file lists.

Ask, with file:line: does it do what the spec says and nothing else; siblings left; conflicts with decisions and guardrails; empty, resume and reconnect cases; tests that pass with the change removed (you check that one). Reply `PASS | NOTES | BLOCK`, then `file:line, important|nit, finding`, at most 15 lines. On BLOCK one respawn fixes it and a new reviewer re-reads; a second BLOCK leaves the task BLOCKED. The verdict goes in the pull request body, passed in the `--why` of `go-getter pr` or `ship` rather than by `gh pr edit`; a missing verdict word counts as NOTES.

## Resources

Before a heavy task (a build, a test run, a container start), check free disk, memory and load against the brief's Limits and against the number of processors. With Limits allowing one heavy task at a time, the holder writes `heavy: <agent>` in the tracking file and removes it when done. Over a limit: remove this run's own directories, do lighter work first (never sleep), and if nothing is left queue a blocking item and stop that task. Work the project assigns to CI goes to CI.

## Context

Context is counted in tool calls you made yourself since the run began (a batched turn counts as one; compaction does not reset the count), because an agent cannot see its tokens and cannot compact itself. The hook counts them in the run record and `go-getter plan run` returns the `context` stop at the project's limit (default 150); a change of area is never a reason to stop. A session that stays alive across a known, short wait (a watch) may send one cheap request every cache lifetime minus two minutes to keep the cache; never for workers or for a session that may not resume. A run that has stopped has no such wait.

## Cleanup

The creator disposes of its own resources; before your report you dispose of what the tracking file still lists: temp files and build cache directories removed; containers, volumes and images removed; every background shell, monitor, watch, scheduled wakeup or job and background agent stopped; slots released after their work is pushed (agents never push: you do), found with `go-getter pool status --mine` rather than from memory, since a slot taken after the report still belongs to the session and is closed by the same check before it answers "done"; a BLOCKED group never pushed is reset to the remote, its diff files kept, then released (release refuses unsaved work; force only on the owner's word). Then no process or port of the run remains. Remove nothing the file does not list, keep the slot's primary build cache, never touch another session's resources. Report what remains and why.

## What stays with the project

The rules above are defaults. What differs per project is an answer or a project artifact, never an edit to this file.

| Project-specific | Default | How a project overrides it |
| --- | --- | --- |
| Agent cap | 3 | the `max-concurrent` answer |
| Guardrail names and bounds | none assumed | its own `docs/guardrails/`, which bind over this file |
| Slots and their scripts | `go-getter pool` | the `slot-tool` answer |
| Merge path | per the `landing` answer | `landing` (`ship`, `pr-only`, `manual`) |
| CI log | `go-getter watch` | the `ci-log` answer (`watch`, `run-log`) |
| Ledger line in the report | none | the project instructions name the command |
| Roles and models | the roster's role for the class, the router's model | the roster decision, cost-routing answers, a routing hook |
| Context limit | 150 calls | the `context-calls` answer |
| Disk floor | 2048 MB | `disk-floor-mb` |

The tool-call budgets, the handoff length, the respawn limit and the review reply length have no answer of their own; a project states another number in its instructions.
