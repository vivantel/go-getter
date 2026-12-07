---
id: 0233-run-commit-subject-conventional
title: "Run parameter commit-subject: conventional"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  commit-subject: conventional
  generated-by: hitl@0.9.0
  pack-answer: commit-subject
  pack-option: conventional
---

## Decision

A commit subject follows Conventional Commits (type(scope): summary). (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
