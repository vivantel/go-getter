---
id: draft-wp13-pool-never-destroys-work
title: The pool frees a slot only on proof of a merge and after its owner lapsed; a closed-unmerged pull request keeps its slot
status: active
accepted-by: sergemso
date: 2026-12-27
tags: [practice-packs, harness, guardrail, coordination]
---

## Decision

Supersedes `draft-wp-closed-unmerged-pr-keeps-its-slot-and-done-work-releases-it` and changes what 0221 commits to; accepted by the owner 2026-12-27 (akasha plan `worktree-pool.md`, WP13).

1. **Closed-unmerged keeps the slot.** It is listed as `closed-unmerged` until the owner releases it or its commits are patch-equivalent to the base. `reap` never frees it.
2. **Merged-ness is proved.** A slot is merged only when its claim is older than the grace and one of these holds: ancestor of the base after moving off its base commit; patch-equivalent to the base; a merged pull request with the same head; branch ref gone and its commits or patches in the base; upstream gone and a merged pull request whose head contains the local tip. A deleted remote branch alone proves nothing.
3. **A live owner keeps its slot.** `reap` frees no slot whose owner is alive, by age or by any merge proof, and checks again under the lock. The owner's own release is unaffected.
4. **A branch at its creation commit** may be reaped after the session ttl only when its owner has lapsed.
5. **Liveness is every tool call.** `acquire`, `worktree new` and `adopt` record the caller's session; a tool call beats the slots that session holds and those its directory or file paths are in.
6. **Nothing is freed unsaved.** Dirty merged slots are backed up first, and the free fails when anything could not be saved. Commits of the lease branch and a rebase, merge, cherry-pick or bisect in progress count as unsaved work.
7. **Adopting a pool slot always claims it**; it never resets it or deletes its branch.
8. **Free means ignored or listed scratch only.** A free slot is detached on the base, has no tracked change, no operation in progress, and only ignored or `scratch` untracked files.
9. **Finished work is released at once.** The verbs that end work release the slot themselves (guardrail `release-the-slot-when-work-is-done`); after a merge the slot is freed only with no uncommitted file and HEAD at the merged pull request's head or its patches in the base.
10. **Release refuses unsaved or unique work** unless forced, and `--backup` archives before forcing.

## Why

Freeing a slot is the one irreversible act in a pool. A deleted remote branch can mean the work was abandoned, and an age or ancestry test says nothing about whether someone is still working in the slot.

## Tradeoffs considered

- **Free merged slots at once, whoever owns them**: reclaims capacity sooner, but destroys a live owner's uncommitted work.
- **Cost accepted**: a merged slot stays claimed up to one claim lease after its owner stops.
