---
id: 0240-pool-on-claim
title: The pool runs `none` when a slot is claimed
status: active
date: 2026-12-28
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: pending owner review (default applied by the run-plan agent)
go-getter:
  pool-on-claim: none
  generated-by: orchestration@0.1.9
  pack-answer: pool-on-claim
  pack-option: none
  rendered: sha256:fa80955663a5624ce5034d4d7e34efbac34debb0171e20a7369d05628203896c
---

## Decision

After a slot is claimed the pool runs `none` in it (`none` means nothing runs), with `GO_GETTER_POOL_SLOT`, `_BRANCH` and `_EPOCH` (claim time, Unix seconds) set. It is bounded in time, runs outside the lock, and a failure never blocks the claim. (pack orchestration@0.1.9).

## Why

Per-slot resources are project specific, so creating them is an answer and not a constant.
