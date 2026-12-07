---
id: 0232-run-finish-checks-step-check
title: "Run parameter finish-checks: step-check"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  finish-checks: step-check
  generated-by: hitl@0.9.0
  pack-answer: finish-checks
  pack-option: step-check
---

## Decision

A step is done when The step's own Check passes. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
