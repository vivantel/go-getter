---
id: 0221-pool-session-ttl
title: A session claim lapses after 43200 seconds
status: active
date: 2026-11-22
tags: [practice-packs, agent-roles, harness]
track: process
accepted-by: sergemso
go-getter:
  pool-session-ttl: "43200"
  generated-by: orchestration@0.1.7
  pack-answer: pool-session-ttl
  pack-option: "43200"
---

## Decision

A branch still at its creation commit may be reaped once claimed for 43200 seconds, and only when its owner has lapsed. (pack orchestration@0.1.7).

## Why

Work is never freed on a guess: a live owner keeps its slot whatever its age, and only unsaved-work-free slots lapse.
