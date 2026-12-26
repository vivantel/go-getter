---
id: draft-reused-worktree-replaces-its-run
title: A reused worktree replaces the run it has left behind
status: draft
date: 2026-12-26
tags: [hooks, enforcement]
---

## Decision

A run record stays keyed to the worktree. `plan run` naming another plan ends it as `replaced` and opens the new one when the worktree is on a branch the run was never worked on. The branches are those it opened on, was run on by name, or finished a step on. A detached HEAD, or a record with no branch, is never replaced. Only a plan under `docs/plans` with a recorded approval replaces a run, never with `--grant`; the CLI checks this on the file, whatever the command line looked like. For the pre-tool hook, naming another plan during a run is a start (0186). Replacing ends the old run, which only removes authority, so an agent may cause it, as it may run `plan stop`; 0186 item 5 lists `run end` as a person's, and this decision does not rely on or change that entry. The new run takes nothing from the old one.

## Why

Worktree pool slots are reused without the run being stopped, so a plan was refused in the name of one being worked in another slot. A project may have its own pool script, so ending the run at go-getter's slot handover would not reach it.

## Tradeoffs considered

- **End the run when go-getter's pool hands the slot over:** exact, but misses a project's own pool script and worktrees reused by hand.
- **Refuse on any branch change, or follow the branch:** a run changes branch between its steps.
- **Cost accepted:** a run that switched branch and ran no `plan run <plan>` or successful `finish-step` there (the run-plan loop calls a bare `plan run`, which notes nothing) can be replaced by another plan named in the same worktree; it is reopened with `plan run`, with fresh counters.
