---
id: draft-allow-raw-push
title: A raw git push of a work branch is no longer redirected to go-getter pr
status: active
accepted-by: sergemso
date: 2026-12-02
tags: [hooks, enforcement]
---

## Decision

Accepted 2026-12-02 by the owner. Amends 0163 item 4 (and the guardrail `raw-commands-redirect-to-verbs`) in one respect; everything else in 0163 stands.

1. A raw `git push` is not denied by the redirect. The `git-push` entry leaves the guardrail's `verbs=` list.
2. `gh pr create` stays redirected to `go-getter pr` and `gh pr merge` to `go-getter ship`; a merge still waits for green CI inside the verb.
3. What else governs a push is unchanged: force, delete and `+refspec` pushes are gated as irreversible (fact 0043 row 1), a push to the default branch is refused by `no-commits-on-the-default-branch`, secrets by `no-secrets-in-added-lines`, and a plain push still follows the run-grants answer (fact 0043 row 5).

## Why

`go-getter pr` is more than a push: it checks, takes a checkpoint, opens a pull request and waits for CI. An agent that only needs to put a branch on the remote (for a review in another session, or to survive a reset) had no permitted way to do it; the denial added a ritual without protecting anything the other guardrails do not already protect.

## Tradeoffs considered

- **Drop the whole redirect:** most friction removed, but a raw `gh pr merge` could land red work; kept for merge and create.
- **Exempt non-default-branch pushes by a hook rule:** same effect for pushes, more code than editing the list.
- **Cost accepted:** a raw push no longer reminds the agent that `go-getter pr` exists; the verb stays documented in `working-a-change`.
