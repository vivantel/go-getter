---
id: 0240-pool-on-claim
title: The pool runs `none` when a slot is claimed
status: active
date: 2026-12-28
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  pool-on-claim: none
  generated-by: orchestration@0.1.9
  pack-answer: pool-on-claim
  pack-option: none
  rendered: sha256:36d3312c013d95da8604f4520bef4518008919b4dff20ef71f21a6c0064d8084
---

## Decision

After a slot is claimed the pool runs `none` in it (`none` means nothing runs), with `GO_GETTER_POOL_SLOT`, `_BRANCH` and `_EPOCH` (claim time, Unix seconds) set. It is bounded in time, runs outside the lock, and a failure never blocks the claim. (pack orchestration@0.1.9).

## Why

Per-slot resources are project specific, so creating them is an answer and not a constant.
