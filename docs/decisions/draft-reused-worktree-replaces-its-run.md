---
id: draft-reused-worktree-replaces-its-run
title: A reused worktree replaces the run it has left behind
status: active
accepted-by: sergemso
date: 2026-12-26
tags: [hooks, enforcement]
---

## Decision

A run record stays keyed to the worktree. `plan run` naming another plan ends it as `replaced` and opens the new one when the worktree is on a branch the run was never worked on. The branches are those it opened on, was run on by name, or had a step started or finished (red or green) on. `go-getter pool release` ends the slot's run; a session end, `reap` and `ship` free slots and leave the run, which may still be worked. A detached HEAD, or a record with no branch, is never replaced. Only a plan under `docs/plans` with a recorded approval replaces a run, never with `--grant`; the CLI checks this on the file, whatever the command line looked like. For the pre-tool hook, naming another plan during a run is a start (0186). Replacing ends the old run, which only removes authority, so an agent may cause it, as it may run `plan stop`; 0186 item 5 lists `run end` as a person's, and this decision does not rely on or change that entry. The new run takes nothing from the old one.

## Why

Worktree pool slots are reused without the run being stopped, so a plan was refused in the name of one being worked in another slot. A project may have its own pool script, so ending the run at go-getter's slot release alone would not reach it. A project pool script that leaves a slot detached, or reuses one branch name for a slot, is not covered: there a person or agent runs `plan stop`.

## Tradeoffs considered

- **Only end the run when go-getter's pool releases the slot:** exact, but misses a project's own pool script and worktrees reused by hand.
- **Refuse on any branch change, or follow the branch:** a run changes branch between its steps.
- **Cost accepted:** a run that switched branch and had no `plan run <plan>`, `plan start` or `finish-step` there yet, or whose branch was renamed, can be replaced by another plan named in the same worktree. Its stop counters, phase state and unanswered owner-queue items go with it, no end report is posted and its session is not told. It is reopened by `plan stop` and `plan run <plan>`.
