---
id: draft-delegation-rules-are-shared
title: The delegation rules are one shared file that lays plans out and runs them
status: active
accepted-by: sergemso
date: 2026-12-24
tags: [coordination, agent-roles, cost]
---

## Decision

Accepted 2026-12-24 by the owner with the plan `roadmap-run-plan-delegation` (vivantel/akasha, `docs/plans/`).

1. The rules are `src/shared/delegation.md`, referenced by `roadmap` and `run-plan`. Amends item 2 of `draft-single-run-flow`, which placed them under `run-plan`.
2. A plan caps a wave at 3 agents unless the `max-concurrent` answer says otherwise.
3. A plan names no model. Its `Run:` line names the executor, the role of the step's class in the roster (`0038-agent-roster`), and routing picks the model at delegation time.
4. A session pings to keep its cache only across a known, short wait; a stopped run has none.

## Why

A plan laid out without the rules that run it makes waves a run cannot use. Two copies would drift.
