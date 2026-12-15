---
id: 0238-approval-belongs-to-the-repository-and-covers-what-a-step-bounds
title: A plan approval belongs to the repository, not the checkout, and its hash covers what a step bounds
status: active
date: 2026-12-15
accepted-by: Sergei Strebulaev
tags: [hooks, enforcement, roadmap]
---

## Decision

Accepted by the owner 2026-12-15. It amends item 1 of 0186 (the key and the hash of the approval record); the rest of 0186 stands.

1. **The record is keyed by the repository** (its common git directory) and the plan's path from the checkout root, so every worktree of one repository shares one approval. A record made under a worktree path by an earlier version still approves that worktree and the other worktrees of the same repository, but only while no record exists under the repository key (a re-approval retires it, so it cannot outvote the newer hash), and of several such records only the latest approval is read. Until a person re-approves, such a record keeps the weaker hash 1: this is the one place the old hole stays open.
2. **The hash covers what a step asks for and bounds**: every field of the step except Progress, Result, Issue (the tooling writes it) and Why and Notes (commentary) (earlier: Do, Done-when, Check, Grants). Plan-level header blocks are still not hashed. Records carry `alg: 2`; a record without it is read by the earlier hash and stays current; a record with any other `alg`, or with no hashes, approves nothing.
3. **Removing a step voids the approval** (of any record), and the refusal names the removed step as it names a changed one. Earlier records did not check removals.

Known and accepted: a record keyed by a worktree that has since been removed is no longer read (a person approves again); two old records approved on the same day tie and the main checkout's is read.

## Why

The record was keyed by the worktree directory, so a plan resumed in another pool slot read as never approved ("no approval recorded by a person") with nothing changed. The hash left out the text that names the files and owner a step may touch, and a deleted step passed unseen. Neither the key nor those omissions served the purpose of the gate: an agent must not loosen its own plan.

Not decided here: approving a shown diff, taking the approval from the harness's question answer, and letting a narrowing edit pass (issue #425).
