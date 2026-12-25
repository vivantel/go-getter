---
name: roadmap
description: Decompose an approved outcome brief into durable knowledge artifacts (facts, decisions, guardrails, procedures) plus a unit tree with scope, Accept, owner kind, capability tags and grants. Use for how to split an approved outcome, not for deciding what to achieve or how success is read (that is `discover`), e.g. "decompose this outcome", "turn this brief into a roadmap", "capture this as an ADR".
---

Decompose an approved outcome brief into units. This skill owns the unit tree (plans, scope, `Accept`, grants) and the knowledge artifacts the decomposition surfaces (decision 0177). It shares its interview mechanics with the `clarify` skill but does not stop at shared understanding: it generates and saves artifacts, following whatever structure the project already uses.

## Input: an approved outcome brief

The input is an approved outcome brief, `docs/outcomes/<id>.md`. Read it and run `go-getter outcome check <id>` first.

- None given, or it does not exist, is not approved, or fails the check: say so and offer `/discover` first. Stop.
- Never invent an outcome. Do not write a hypothesis, meter, target, window or attribution method yourself, and do not start from a bare idea: what to achieve and how success is read belong to `discover`. The interview here covers only how to split the approved outcome.

## Output

- The knowledge artifacts the decomposition needs (facts, decisions, guardrails, procedures).
- The unit tree, one plan file, where each unit carries its scope, `Accept` where the unit needs one, owner kind, capability tags and grants, laid out as waves of parallel steps each with the agent role that executes it and an effort.

## Interview mechanics

Walk down each branch of the decision tree, resolving dependencies between decisions one-by-one.

Ask questions one at a time, waiting for feedback before continuing. Asking multiple questions at once is bewildering.

If a *fact* can be found by exploring the environment (filesystem, tools, etc.), look it up rather than asking. The *decisions* are the user's — put each one to them with your recommended answer and wait for theirs.

When a decision has discrete options:
- Cap at 4 total, free-text catch-all included. If more genuine options exist than fit, merge the most similar/adjacent ones rather than exceeding the cap or dropping the free-text slot.
- State each option's tradeoff against the others; mark the recommended one "(Recommended)".
- Numeric answer (count, date, size)? Skip the list, ask openly with an optional default — plain-number answers collide with plain-number labels.
- Selectable-question tool available? Use it; its built-in "Other" option is the free-text catch-all — don't number options yourself or add a second "something else" entry.
- No tool: number each option with plain digits, then append exactly one final option inviting free text — never both an in-list "something else" and a separate "type your own".

## Detect the project's knowledge structure

Before writing anything, determine how this project already stores knowledge:
1. Look for a known convention (e.g. a knowledge-steward-style skill file describing fact/intent/guardrail/skill formats and directories).
2. If none is found, look for existing decisions/ADR, facts, or guardrails directories and infer the format from real examples already there.
3. If neither exists, ask the user where and in what format to write, before proceeding further.

Never invent a directory convention that doesn't match what the project already does.

## Numbering facts and decisions

Facts and decisions: `docs/{facts,decisions}/NNNN-slug.md` — 4-digit, 1-based, per directory; count existing files to find the next number (`0001` in a fresh directory). Guardrails and procedures: `docs/{guardrails,skills}/slug.md`, no numeric prefix — looked up by topic, not creation order.

## Classify at the end, not during

Do not tag or classify decisions while the interview is running — keep the interview itself as uncluttered as the base `clarify` skill. Once every question is resolved, classify each one into exactly one mode:
- **Descriptive** — this is what is true right now (an environmental fact, or a value the team chose)
- **Axiomatic** — this is what the team commits to, with context and rationale (an intent / decision record)
- **Normative** — this is what must or must not happen, derived from an axiomatic commitment plus a descriptive fact (a guardrail)
- **Procedural** — this is how to decide or act (a procedure)

Any of the four types may be bounded or
provisional: add `expires` (a date or condition — when it stops being
current). `status` is one of `draft | active | superseded | deprecated`;
`superseded` also requires `superseded-by: <decision-id>`. A decision
reaching `active` also gets `accepted-by: <name>` — the accountable
party, not necessarily whoever runs the commit. If
`docs/skills/tags.md` exists, check any tag against it before
assigning; propose additions there when none fit.

## What must be captured

- Every explicit or implicit intent (a presupposition unambiguous enough to count as a commitment) must be captured as a record — never silently dropped.
- An intent becomes a full ADR/decision-record entry only if it is hard to reverse, surprising without context, or the result of a genuine tradeoff. An intent that fails all three still gets saved, but as a lighter artifact (a decision fact or inline note) rather than a full record.
- Descriptive, Normative, and Procedural decisions are written as real artifacts too (facts, guardrails, procedures respectively), in the detected format and economy (`../../shared/artifact-model.md`) — not just labeled in a summary. The plan file itself is exempt from that economy rule, same as a decision.

## Avoid duplicates

Before writing any artifact, search existing artifacts (by title, topic, frontmatter) for a likely match. If one is found, propose it ("this looks like an update to X — update it, or is this new?") and wait for confirmation rather than guessing. Extend matched files; never blindly overwrite.

## The changeset implementation plan

Alongside the knowledge artifacts, produce one more file: the unit tree, as a changeset implementation plan for the approved outcome. This file must be self-sufficient for a **completely fresh session with zero prior context** — not just a resumed one. Every step spells out the full context a cold agent would need: exact file paths, what to do, why it matters, and what "done" looks like — never a reference like "as discussed above." Each step carries a status marker updated in place as work progresses, so re-reading the file alone tells any session — the same one, a resumed one, or a brand new one — exactly what remains.

Write each step in the format `go-getter plan` reads:

```
### 1.2 Title — [ ]‖
Class: <class> · Effort: <level> · Needs: <step ids, or none> · Check: `<command that proves Done-when>`
Owner: agent
Scope: <paths it may write>
Run: Wave <wave> · Cluster: <name> · Owns: <paths> · Executor: <role> · Review: <the review step, or none with the reason>
Context: …
Do: …
Done-when: …
```

- Ids are dotted alphanumerics (`1.2`, `A.3`, `2.1a`). Markers: `[ ]` pending, `[~]` in progress, `[x]` done, `[!]` blocked, `[>]` moved to another plan. `‖` after the marker means the step runs at the same time as the others of its wave.
- `Class` is explore, plan, implement, review or debug (default implement). `Effort:` is low, medium or high, on every step. Add `Tier:` (small, medium, large) only when a step is harder or easier than its class, and `Data:` (confidential or restricted) when it handles data above internal.
- `Needs` lists only ids in the same plan, with no cycles.
- `Owner:` is `human`, `agent` or `either`; the parser rejects any other word. An extra condition ("then the owner merges") goes in `Scope`.
- Each unit also states its capability tags (hard filters; never a model name) and the grants it may hand to sub-units.
- `Accept` is one runnable command in backticks: `go-getter work accept` runs it, under a worker who never held the unit unless `self-accept` is on, and `plan done` refuses the step until it passes.
- A plan, a feature and a unit with children need an `Accept`, in the `Key: value` lines directly under its `#` or `##` heading (a phase is a unit only with an `Id:` line there). A step states one when the acceptance is not the `Check`, else it is left out. Prose criteria go in `Done-when`. `work accept` does not run a `human:` or `meter:` acceptance, so write one only on a plan or feature, never on a step.

### Order the work: graph, waves, clusters

The rules for clusters, slots, briefs and review are in `../../shared/delegation.md`; read it before laying out the plan and point to it, do not copy it.

1. Draw the dependency graph first: a step needs another only when it uses its result. Then cut it into waves: steps that can run at once form a wave and carry `‖`. The critical path is the longest chain through `Needs`; name it in the plan.
2. Steps whose owned paths overlap never share a wave: merge them into one cluster (one agent, one step or a chain of steps) or order them with `Needs`. Shared, lock and generated files belong to one step.
3. Plan at most 5 agents at once by default (the project's `max-concurrent` answer overrides), reviewers included, each cluster in its own slot. A wider wave splits into sub-waves, longest chain first: a step of the later sub-wave names in `Needs` the step whose slot it takes, and its `Context` says the need is for the slot only. Leave these slot needs out of the critical path.
4. Put a "Run order" block near the top: the waves side by side, each step with its cluster, then the critical path. A wave is not a `## Phase` heading: a run stops at the end of a phase, so use phases for units of delivery.
5. Write steps in run order: no step before one it needs, and an `Owner: human` or `Class: plan` step after every step that does not wait for it, because a run stops at the first unfinished step in the file.

State the build venue once near the top (runner or local), from the project's rules; look it up, do not ask when a rule answers it. No step assumes a build that those rules forbid: its `Check` then reads the runner's result.

### Name the executor

A plan names no model, in `Run:` or anywhere else. `Executor:` is the agent role that does the step, taken from its `Class` in the project's roster: `planner` (plan), `explorer` (explore, research included), `implementer` (implement), `reviewer` (review), `tester` (debug); `human` for an `Owner: human` step. A project whose roster has other ids uses those; with no roster, or no role for the class, write `general`. The run delegates to that role and routing picks the model then. State once in the plan that a hook's routing wins, and that a step run by another executor than its `Run:` line says so in the handoff.

A step that changes production code is `implement`, not `debug`: a tester does not change it. A read-only role returns its findings or draft, and the run's parent writes the file.

The role follows from the class, not from the kind of work. `Effort:` and `Tier:` say what the work needs; they are advisory, since routing goes by class and reads neither. Defaults:

| Kind of work | Tier | Effort |
| --- | --- | --- |
| Docs, status flips, housekeeping, CI plumbing, narrow edits | small or medium | low or medium |
| CI reading and fixes, tests to a clear spec | medium | high |
| Design with trade-offs, flaky-test diagnosis, a hand-resolved merge, a decision draft | large | medium or high |
| Cold cross-cutting review of protocol, security or a large diff | the strongest the router allows (`large`) | high |

Work not in the table keeps its class's defaults.

### Resolve owner questions in the plan

The interview settles how to split the outcome. For every question a step would still put to the owner, write the answer into the plan as a default, one line each, which the start sheet lists for approval:

```
**Default**: D1 (1.2) <choice>. Alternative: <other choice>. Effect: <what changes, and what reversing costs>
```

- Its class is `default`, and the run proceeds on it. A reversible choice is never a stop.
- Use `blocking` only for what cannot proceed without an answer: a missing secret, an owner-only merge, a device in the owner's hands.
- Write one "Owner queue" block, long-lead items first: each item with its class, the step it belongs to, the recommendation, and, for a `blocking` item, the steps that wait for it. An action with its own `Owner: human` step needs no queued item: the run stops at the step. Ask any other `blocking` item before the run starts: any open one stops the whole run, and `plan queue add` files an item that has both a recommendation and a `--proceeds` line as `default`, so queue a `blocking` item without `--proceeds`. An action only the owner can do is also its own step with `Owner: human` (except the merge under `per-run`, see Plan the reviews: list it in the Owner queue block and do not queue it with the CLI).

### Plan the reviews

- Every change outside docs gets a review step, which names the steps it covers in `Needs`; one review step may cover a wave. Reviewers are always fresh and read-only, never the author.
- Under `per-run` delivery the pull request waits for every step, so write no `Owner: human` merge step: put the merge in the Owner queue and state `landing: pr-only`.
- Under `per-step` a later review step comes too late: each step is reviewed before its own pull request.
- A review step carries the highest `Data:` of the steps it covers.
- A large diff is reviewed by 3 reviewers at once in disjoint slices (one `‖` step per slice, the slice's paths in `Context`, its verdict file in `Scope` and `Owns`), then by one cross-slice pass that needs all three.
- A hand-resolved merge is reviewed with two diffs: the squash diff and `git show --cc`.
- Under `per-phase` delivery the pull request opens only when its phase is done. So a review step's `Check` reads a verdict file, never the pull request, and a step that needs the pull request (an owner's merge) goes in a later phase. A review shares the phase of every step it covers, or the pull request can open unreviewed. An owner-only merge also needs `pr-only` landing: state `landing: pr-only` in the plan, and read the project's `landing` answer. If that is not `pr-only`, write that the plan's `pr-only` binds the run, and put it in the Owner queue.

### End with State

The last section of the plan is a State section a session with no other context can start from. Write its per-step status with `go-getter plan state <plan>`, which creates the section, then fill these lines below the generated block:

```
Last commit: <sha and subject, or none>
Open gaps: <what is unproven or undecided, or none>
Next: <the exact first step and its first command>
```

A plan is not a 5th artifact type: it carries no `status` from the enum above, and no `expires` — only its own per-step done/pending/blocked legend. The test for which bucket content belongs in: a procedure doesn't name the specific objects it acts on — those are supplied at invocation. A plan does — it names concrete files, decisions, and steps for one occasion. If a candidate procedure hardcodes the files/decisions it acts on, it's actually a plan.

Before finalizing this file, verify each step's Done-when against each named file's actual content — not memory or assumption. A Done-when that can't be satisfied by its own preceding steps is a defect in the plan, like any other error.

After writing any fact, decision, guardrail, or procedure to disk, add or update its row in that type's `INDEX.md` — format defined in `../../shared/artifact-model.md` — if one exists.

Follow the same structure-detection rule for this file: reuse an existing plans/tasks directory convention if the project has one; otherwise default to `docs/plans/<slug>.md`.

## End of session

After writing the plan and its State, run both; they only read:

```
go-getter plan status <plan>
go-getter plan next --json <plan>
```

The plan must parse (no unknown field value, unknown `Needs` id or dependency cycle), and the first wave must list at most 3 parallel steps (or the `max-concurrent` answer). `plan next --json` lists at most 4 ready steps, so also count the `‖` steps of the first wave in the file. Fix the plan and rerun until both hold.

End the session with the ready steps as numbered options (at most 4), so the user can pick the next step by number or id. If the commands are unavailable, list the first ready steps the same way.

## Before writing anything

List every file this session intends to create or update — path and artifact type (fact / intent / guardrail / skill / plan) — and get one explicit go-ahead before touching disk. This is a wider blast radius than a single-file change, so the extra checkpoint is cheap insurance.

## Hard limits

Never execute or implement the changeset plan yourself. Writing the knowledge artifacts and the plan file is the deliverable — running the plan is a separate, later action, in a separate session.

Do not externally communicate any part of the plan until the user has confirmed shared understanding, and do not write any artifact file until the final go-ahead in "Before writing anything" above.
