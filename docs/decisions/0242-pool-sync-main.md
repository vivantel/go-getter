---
id: 0242-pool-sync-main
title: Moving the main checkout to the base on warm is off
status: active
date: 2026-12-28
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: pending owner review (default applied by the run-plan agent)
go-getter:
  pool-sync-main: off
  generated-by: orchestration@0.1.9
  pack-answer: pool-sync-main
  pack-option: off
  rendered: sha256:f84b253687828b0039e6f81ffe1dbb9b9044155b7ac43bd09ea99cab281f4695
---

## Decision

With `on`, `go-getter pool warm` moves the main checkout to the base when it is detached, clean and holds no commit that is neither in the base nor on a remote; with `off` it is never moved. (pack orchestration@0.1.9).

## Why

The main checkout is the user's, so the pool moves it only when asked.
