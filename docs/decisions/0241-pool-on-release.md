---
id: 0241-pool-on-release
title: The pool runs `none` when a slot is freed
status: active
date: 2026-12-28
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  pool-on-release: none
  generated-by: orchestration@0.1.9
  pack-answer: pool-on-release
  pack-option: none
  rendered: sha256:d9dd6bd9b86230f48e5c932904accdaef18f1ab55b4d027a8cd6c0cdef6852a6
---

## Decision

Each time a slot is freed the pool runs `none` (`none` means nothing runs), with `GO_GETTER_POOL_SLOT`, `_BRANCH`, `_EPOCH` and `_HOW` (`released`, `forced`, `reaped` or `ended`) set. It is bounded in time, runs outside the lock, a failure never blocks the release, and the slot is not handed out again until it returns or times out. (pack orchestration@0.1.9).

## Why

A command still cleaning up must not delete what the next owner of the slot has made.
