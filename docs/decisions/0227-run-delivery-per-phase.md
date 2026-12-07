---
id: 0227-run-delivery-per-phase
title: "Run parameter delivery: per-phase"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  delivery: per-phase
  generated-by: hitl@0.9.0
  pack-answer: delivery
  pack-option: per-phase
---

## Decision

A run opens its pull request One pull request per phase. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
