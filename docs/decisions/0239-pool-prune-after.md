---
id: 0239-pool-prune-after
title: Pool backups and moved-aside directories are pruned after `none` days
status: active
date: 2026-12-28
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: pending owner review (default applied by the run-plan agent)
go-getter:
  pool-prune-after: none
  generated-by: orchestration@0.1.8
  pack-answer: pool-prune-after
  pack-option: none
  rendered: sha256:b2052b0310420a29af404a26cdd8f3cd0974f7f46cee7bf4578e65f1997f1565
---

## Decision

`go-getter pool doctor` lists backups and `orphan-*` directories with their age and size, and deletes those older than `none` days (`none` means it deletes nothing). Of the directories, only those the pool moved aside are deleted. (pack orchestration@0.1.8).

## Why

A backup may be the only copy of the work, so nothing is deleted unless the project sets an age.
