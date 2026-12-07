---
id: 0237-run-context-calls
title: A run hands over after a number of its own tool calls
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  context-calls: "150"
  generated-by: hitl@0.9.0
  pack-answer: context-calls
  pack-option: "150"
---

## Decision

A run's session hands over to a fresh one after 150 of its own tool calls, counted by the pre-tool hook in the run record (pack hitl@0.9.0).

## Why

A long session degrades; the run record and the State section carry the work (single-run-flow, step S11).
