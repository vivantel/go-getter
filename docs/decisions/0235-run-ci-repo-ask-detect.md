---
id: 0235-run-ci-repo-ask-detect
title: "Run parameter ci-repo-ask: detect"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  ci-repo-ask: detect
  generated-by: hitl@0.9.0
  pack-answer: ci-repo-ask
  pack-option: detect
---

## Decision

A run finds its CI repository From the git remote. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
