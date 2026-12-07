---
id: 0234-run-attribution-trailers
title: "Run parameter attribution: trailers"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  attribution: trailers
  generated-by: hitl@0.9.0
  pack-answer: attribution
  pack-option: trailers
---

## Decision

Commit and pull request bodies use Yes: a Why body and Refs trailers (go-getter:attribute). (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
