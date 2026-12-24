# Export reports as CSV

Outcome: `docs/outcomes/report-export.md`. An operator exports any report as a CSV file from the command line.

Build venue: local. The project's rules allow `node --test` on the working machine; the full suite runs in CI.

Routing: each `Run:` line names the agent role that does the step; a hook's routing wins and picks the model at delegation time; another executor than the line names goes in the handoff.

`landing: pr-only`
Written for `per-phase` delivery.

## Run order

```
Wave A1 (now, 3 agents)          Wave A2 (when a slot frees)   Wave B (serial)
  1.1  CSV writer    Writer        1.4  manual page  Docs        2.1  export command  Command
  1.2  filter parser Parser                                      2.2  review          Review
  1.3  CI job        CI                                          2.3  land            owner
```

Critical path: 1.1 -> 2.1 -> 2.2 -> 2.3. 1.4 needs no earlier result; it names 1.3 in `Needs` only for its slot.

## Resolved in advance

**Default**: D1 (1.1) quote every field. Alternative: quote only where needed. Effect: files are about 10 percent larger and always parse; reversing it changes one function.
**Default**: D2 (2.1) name the flag `--csv`. Alternative: `--format csv`. Effect: shorter to type; a second format later needs the longer flag.

## Owner queue

1. `blocking` for 2.3 (long-lead): merge the pull request; only the owner may merge. Recommendation: merge when CI is green and the verdict is not BLOCK. Waits for it: step 2.3. Not queued with the CLI: 2.3 is `Owner: human`, so the run stops there. Landing is `pr-only`, so nothing else merges.
2. `default` for 1.1: D1, quote every field.
3. `default` for 2.1: D2, name the flag `--csv`.

## Phase 1: build and review

### 1.1 Write the CSV writer — [ ]‖
Class: implement · Effort: medium · Needs: none · Check: `node --test test/csv-writer.test.mjs`
Owner: agent
Scope: src/csv-writer.mjs, test/csv-writer.test.mjs
Run: Wave A1 · Cluster: Writer · Owns: src/csv-writer.mjs, test/csv-writer.test.mjs · Executor: implementer · Review: in 2.2
Context: reports are arrays of plain objects; nothing writes them as text yet.
Do: write the failing test, then export `toCsv(rows)` from `src/csv-writer.mjs`, quoting every field (D1).
Done-when: the Check passes for an empty report, a quote and a line break inside a field.

### 1.2 Parse the export filter — [ ]‖
Class: implement · Effort: medium · Needs: none · Check: `node --test test/filter.test.mjs`
Owner: agent
Scope: src/filter.mjs, test/filter.test.mjs
Run: Wave A1 · Cluster: Parser · Owns: src/filter.mjs, test/filter.test.mjs · Executor: implementer · Review: in 2.2
Context: the command takes `--where key=value`; no parser exists.
Do: write the failing test, then export `parseFilter(text)` from `src/filter.mjs`.
Done-when: the Check passes for one filter, two filters and a malformed one.

### 1.3 Run the export tests in CI — [ ]‖
Class: implement · Effort: low · Tier: small · Needs: none · Check: `grep -q 'node --test' .github/workflows/ci.yml`
Owner: agent
Scope: .github/workflows/ci.yml
Run: Wave A1 · Cluster: CI · Owns: .github/workflows/ci.yml · Executor: implementer · Review: in 2.2
Context: CI runs only the lint job.
Do: add a job to `.github/workflows/ci.yml` that runs `node --test`.
Done-when: the Check passes and the workflow file parses.

### 1.4 Write the manual page — [ ]
Class: implement · Effort: low · Tier: small · Needs: 1.3 · Check: `grep -q -- '--csv' docs/export.md`
Owner: agent
Scope: docs/export.md
Run: Wave A2 · Cluster: Docs · Owns: docs/export.md · Executor: implementer · Review: none, docs only
Context: 1.3 is in Needs for its slot only (at most 3 agents at once).
Do: describe the `--csv` and `--where` flags in `docs/export.md` with one example each.
Done-when: the Check passes and both flags have an example.

### 2.1 Add the export command — [ ]
Class: implement · Effort: medium · Needs: 1.1, 1.2 · Check: `node --test test/export.test.mjs`
Owner: agent
Scope: src/export.mjs, test/export.test.mjs
Run: Wave B · Cluster: Command · Owns: src/export.mjs, test/export.test.mjs · Executor: implementer · Review: in 2.2
Context: joins `toCsv` (1.1) and `parseFilter` (1.2).
Do: write the failing test, then add `src/export.mjs` with the `--csv` (D2) and `--where` flags.
Done-when: the Check passes on a filtered and an unfiltered report.

### 2.2 Review the change — [ ]
Class: review · Effort: high · Needs: 1.3, 1.4, 2.1 · Check: `grep -Eq '^(PASS|NOTES)' docs/plans/evidence/export-review.md`
Owner: agent
Scope: docs/plans/evidence/export-review.md
Run: Wave B · Cluster: Review · Owns: docs/plans/evidence/export-review.md · Executor: reviewer · Review: is the review, by a fresh read-only agent
Context: a small diff, so one reviewer reads it whole.
Do: give the reviewer this file, the diff in a scratch file and the project's rules; write its verdict to `docs/plans/evidence/export-review.md`, and pass the verdict line in the `--why` of the command that opens the pull request.
Done-when: the Check passes.

## Phase 2: land

### 2.3 Land the pull request — [ ]
Class: implement · Effort: low · Needs: 2.2 · Check: `gh pr view --json state --jq .state | grep -q MERGED`
Owner: human
Scope: the pull request, once CI is green
Run: Wave B · Cluster: owner · Owns: nothing · Executor: human · Review: done in 2.2
Context: merging is the owner's action (Owner queue, item 1).
Do: merge the pull request.
Done-when: the Check passes.

## State

<!-- go-getter:state:begin -->
Generated by `go-getter plan state` from the step markers, the run record and the issue state; edit outside these two marker lines.

Steps of docs/plans/parallel-sample.md: 7 in all, 0 done, 0 in progress, 0 blocked, 0 moved, 7 pending.
- Done: none
- In progress: none
- Blocked: none

Run: none recorded.
<!-- go-getter:state:end -->

Last commit: none, nothing is built yet.
Open gaps: none.
Next: approve the plan, then start 1.1, 1.2 and 1.3 together, each in its own slot; first command `go-getter plan run docs/plans/parallel-sample.md`.
