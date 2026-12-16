---
id: draft-explain-skill-and-shared-ask-protocol
title: An explain skill asks the decisions a conversation left open; one shared protocol shapes every question to a person
status: draft
date: 2026-12-16
tags: [packaging, coordination, eval]
---

## Decision

Proposed 2026-12-16 from the owner's answers in the session that filed akasha step G1. The owner accepts, amends or rejects it; an `active` decision also gets `accepted-by`.

1. **A skill `explain`.** It collects the decisions the assistant stated in its own replies of the conversation that nobody has answered, and asks them with the host's question tool. Its scope is the conversation, not the knowledge base, the plans or the run queue. Nothing open: it says so and stops, and never invents a decision.
2. **Read-only.** It writes no file and runs no command. It ends with a table of each decision, the choice and what it changes; recording is the person's next request.
3. **Order and passes.** Dependencies first, then impact, in waves of at most four questions per call, the rest rechecked after each wave. One further pass for decisions the answers raised, then it stops.
4. **One shared ask protocol** (`src/shared/ask-protocol.md`): one decision per question, at most four options with the free-text catch-all included, a tradeoff each, the recommended option first, the tool's own "Other", numbers asked openly, batching. `clarify`, `explain` and the "At a stop" step of `run-plan` reference it; the rules move out of `clarify` and change nothing for it.
5. **How it is tested, and the open eval question.** go-getter's `eval` is deterministic (scripted `init` against fixtures, no model), so it cannot run a conversational case. Decision 0214 keeps model-run skill evals in kms, which holds the model-backed promptfoo harness; `explain` reads no artifact, so kms is not a natural owner either. This decision settles only what is checkable here: `compiler/test/explain-skill.test.mjs` pins the skill's contract in its text (scope, read-only, order, one re-scan, nothing open, the shared protocol). **Open for the owner:** whether the model-run cases (an answered decision is not asked again, nothing open, more than four decisions) get a home in kms, in a new go-getter model harness, or stay untested.

## Why

The owner typed the same request, to explain the open decision points with recommendations and alternatives through the question tool, 327 times in 237 sessions across 15 projects in 30 days, and the model used the question tool in 324 of those turns. A skill removes the retyping and fixes the shape the owner kept asking for. Three skills now shape the same kind of question; one source stops them drifting.

## Tradeoffs considered

- **Mode of `clarify`:** no new name, but `clarify`'s contract is a plan the person brings, so its description and triggering get worse.
- **Copy the rules into `explain`:** no edit to existing skills, but three copies drift.
- **Read the knowledge base for open decisions:** broader, but it duplicates `plan status` and the queue and was not what the requests ask for.
- **Record answers, or offer to:** saves the owner's follow-up in 15% of cases, but an agent then writes owner decisions, which `run-plan` reserves for a person.
- **Loop until none remain:** removes the owner's re-runs (11% of cases), but can chase ever finer decisions without end.
