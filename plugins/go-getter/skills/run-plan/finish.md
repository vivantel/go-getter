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
