---
id: 0228-run-empty-run-none
title: "Run parameter empty-run: none"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  empty-run: none
  generated-by: hitl@0.9.0
  pack-answer: empty-run
  pack-option: none
---

## Decision

A run with nothing to do: Report only. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
