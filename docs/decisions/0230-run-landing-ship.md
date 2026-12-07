---
id: 0230-run-landing-ship
title: "Run parameter landing: ship"
status: active
date: 2026-12-07
tags: [practice-packs, hooks]
track: process
accepted-by: Sergei Strebulaev
go-getter:
  landing: ship
  generated-by: hitl@0.9.0
  pack-answer: landing
  pack-option: ship
---

## Decision

A finished unit lands with go-getter ship. (pack hitl@0.9.0).

## Why

The plan run reads this answer with `go-getter` instead of asking mid-run (single-run-flow, steps S8 and S10); the recommended option is the default.
