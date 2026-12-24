---
id: draft-single-run-flow
title: A plan is run by one loop, plan next; autonomy is the run record and the human decisions are settled once, in advance, on a start sheet
status: active
accepted-by: sergemso
date: 2026-12-02
tags: [coordination, hooks, enforcement]
supersedes: [draft-plan-autonomy]
---

## Decision

Accepted 2026-12-02 by the owner. Design: `docs/plans/assets/single-run-flow-design.md`. Plan: `docs/plans/single-run-flow.md`.

1. **One loop.** `go-getter plan next` is the only entry point. A run record present adds caps, grants and the counted stop codes; none present is the manual loop. `plan next --auto`, `plan start --auto` and `go-getter run` stay as deprecated spellings for one release, then are deleted.
2. **One skill.** `run-plan` replaces `autonomous-run`; delegation is its `delegation.md`. `ship` is the per-step finish the loop calls. (The file has since moved: see `draft-delegation-rules-are-shared`.)
3. **Stops by what unblocks the run.** Five classes: `owner`, `time`, `blocked`, `external`, `continue`; every code (the five of 0130, `plan-unapproved`, and the new `window`, `external-red`, `context`) belongs to exactly one. A run ends at a stop and reports; a new session resumes from the State section, generated from the markers, the run record and the issue state.
4. **Human decisions in advance, in batch.** One start sheet (plan hash, command shapes, long-lead owner actions, `default` decisions, caps, `delivery`, `empty-run`) is approved in one act. A shape nobody foresaw is denied, queued and its steps skipped; it never interrupts. Questions are asked once, at a stop, from a queue of `blocking`, `default` and `fyi` items (extends 0168 from units to runs).
5. **A run reads the branch it is on**, after merging the default branch; it refuses on a conflict, a dirty tree or a failed fetch.
6. **Gates are machine-readable.** `plan next` excludes `Human:` and `Owner: human` steps and returns `owner`; a `Window: <ISO date>` returns `time` with the date.
7. **Delivery is a project answer:** `per-step`, `per-phase` (default) or `per-run`. Push after every step in all three.
8. **Person-only rules narrow.** Ending a run only removes authority, so any actor may. Grants and the always-human set (force-push, history rewrites, settings, tags, releases, publishing) are unchanged. Amends fact 0043 row 12 and 0164 (for plans, the `plan-delivery` answer gains two values).
9. **Phase boundary and context stop.** A phase boundary is the end of a `## Phase N` heading of the plan (no new syntax). The context stop counts the parent's own tool calls (about 150) in the run record through the pre-tool hook where the host supports it, else by the skill's prose count; per-host support is verified in plan step S12.
10. **Termenbox's parameters become project answers** with a recommended default each: slot tool, landing, CI log read, Finish checks, disk floor, commit subject format, attribution, the ci-repo ask.

## Why

Three flows overlap, and the heaviest, `run`, binds authority with several separate person-only acts that a project in real use replaced with its own `/run-plan` (termenbox: median owner asks per run fell from 8 to 0 once a queue and stop classes existed). Batching the decisions up front keeps what the ceremony protected and removes the interruptions.

## Tradeoffs considered

- **Keep `run` and `plan --auto` beside the loop:** nothing breaks, but two surfaces stay.
- **Grant on first incident:** fewer predicted grants, but each is an interruption; batching in advance was preferred.
- **Hook-enforced stops cleared by a person:** stronger, but a ritual a person must perform; a stop ends the run instead.
- **Delegation as a second skill:** shorter skills, but it splits the one skill the owner asked for.
- **One PR per run as the only mode:** cheapest to merge, but large to review and one red check holds every step; hence the answer.
- **Cost accepted:** an unforeseen grant costs a skipped step until the next stop; the meter `unforeseen grants per run` shows whether the prediction works.

## Amendment 2026-12-04

Owner, 2026-12-04: there are not to be several hard-to-tell commands for running a plan, and every execution is as autonomous as possible. This amends item 1 only (its "none present is the manual loop"); every other item stands.

1. **There is no manual mode.** `go-getter plan next` always acts as a run: it applies the caps, the grants and the counted stop codes of the run record. Where no record exists and the plan is approved, the first call opens one from the project's answers (caps, grants, `delivery`, `empty-run`); where the plan is not approved it stops as `owner` with code `plan-unapproved` and names the one act that approves it (the start sheet, item 4). The old listing of ready steps remains only as `plan status` and `plan next --json` for a reader that wants to look, and it never starts or advances a run.
2. **One way to start.** Approving the plan is the single act that grants autonomy (item 4); nothing else is needed to run, and nothing in a flag or a second command changes how autonomous a run is. `plan next --auto`, `plan start --auto` and `go-getter run` stay as deprecated spellings for one release and print a notice, as item 1 said.
3. **What this costs.** A person who wants to take steps one at a time no longer has a mode for it; they stop the run (`plan stop`, which any actor may call) or read `plan status`. The first call of a loop on an unapproved plan is a stop, not a listing.

