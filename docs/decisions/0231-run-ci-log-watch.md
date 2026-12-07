---
id: 0231-run-ci-log-watch
title: "Run parameter ci-log: watch"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  ci-log: watch
  generated-by: hitl@0.9.0
  pack-answer: ci-log
  pack-option: watch
---

## Decision

A run reads a CI result with go-getter watch --until done -- <command>. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
