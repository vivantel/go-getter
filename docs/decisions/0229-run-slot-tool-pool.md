---
id: 0229-run-slot-tool-pool
title: "Run parameter slot-tool: pool"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  slot-tool: pool
  generated-by: hitl@0.9.0
  pack-answer: slot-tool
  pack-option: pool
---

## Decision

A run takes its working directory with go-getter pool slots. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
