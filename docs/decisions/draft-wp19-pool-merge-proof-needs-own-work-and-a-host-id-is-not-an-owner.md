---
id: draft-wp19-pool-merge-proof-needs-own-work-and-a-host-id-is-not-an-owner
title: A pool merge proof needs work of the claim's own branch, and a host's session id does not hand over unsaved work
status: draft
date: 2026-12-28
tags: [practice-packs, harness, guardrail, coordination]
---

## Decision

Pending the owner's acceptance. Narrows points 2, 5 and 6 of `draft-wp13-pool-never-destroys-work`; everything else in it stands.

1. **Ancestry proves a merge only of the branch's own commits.** A tip in the base counts when the branch's reflog holds a commit, cherry-pick, revert, am or merge commit of its own. Otherwise the slot is treated as one at its creation commit.
2. **A proof does not cover work started after it.** A slot whose lease branch has not moved since it was last handed out, and holds uncommitted files or an operation in progress, is kept. So is a slot whose HEAD left its lease branch and holds work.
3. **The session is the owner, and the host's id names it.** `--session`, else `GO_GETTER_SESSION`, else the id the host gives its commands. A live slot that names a session is handed to that session only. Unsaved work is handed over only to a caller that named the session itself.
4. **A claim recorded without the caller working there frees nothing and locks out no caller with no id.** That is a tool call's record, and an `adopt` under the host's id alone.
5. **A cleared or switched session has not ended** for the pool; nothing is released. A switched one keeps its claims. A cleared one marks them for a minute, and the session that starts on a clear takes them up: a marked slot it is in becomes its own; a marked named slot elsewhere it may resume while clean, or release; with `pool-only` on and no slot it is given a marked unnamed slot that holds nothing.
6. **A tool call's record does not let another session release the slot.** Only a caller with no id passes it.

## Why

The pool freed a resumed or fast-forwarded branch with no work of its own, moving uncommitted files to a backup. Agents of one session share the host's id, so the id cannot say which of them wrote what is in a slot.

## Limits

- Subagents of one session are one owner to the pool: a sibling that asks for the same branch gets the slot while it holds no unsaved work. Give parallel agents different branches.
- Nothing says which new session followed which cleared one. Two terminals cleared within a minute may swap empty slots, or each take over the other's clean named one; a process the cleared session left running then sits in a slot that is now another's.
- A terminal cleared in a slot hands that slot to any session that starts on a clear in the same directory within the minute, unsaved work included.
- The order of the two hooks on a clear is not documented. If the start runs before the end has marked, a further slot is taken and the branch is refused as to any other session.
- A session end finds slots in another repository only when the session started in a repository with go-getter state and a tool call named the slot's path or ran in it. Otherwise `reap` frees them once the owner lapses.
- A branch whose commits were all made elsewhere and fetched is proved merged only by its pull request.
- A lease with no session, as earlier releases wrote it, is refused to a caller that has an id until its owner lapses.

## Tradeoffs considered

- **Free on ancestry or patch equivalence alone**: reclaims slots sooner, and takes work that was never merged.
- **Treat the host's id as the owner in full**: a resume with unsaved work needs no flag, and two sibling agents end up in one checkout.
