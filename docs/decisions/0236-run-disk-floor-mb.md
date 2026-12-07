---
id: 0236-run-disk-floor-mb
title: A run keeps a floor of free disk
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  disk-floor-mb: "2048"
  generated-by: hitl@0.9.0
  pack-answer: disk-floor-mb
  pack-option: "2048"
---

## Decision

A run stops as an owner item when free disk falls below 2048 MB (pack hitl@0.9.0).

## Why

A full disk fails a run in ways that look like code defects (single-run-flow, step S10).
