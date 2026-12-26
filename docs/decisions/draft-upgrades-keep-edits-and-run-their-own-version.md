---
id: draft-upgrades-keep-edits-and-run-their-own-version
title: An upgrade keeps hand edits and each checkout runs its own CLI version
status: draft
date: 2026-12-26
tags: [practice-packs, enforcement]
---

## Decision

A rendered artifact records a hash of what it says (`go-getter.rendered`); `update` leaves one that no longer matches, or that differs and records none, unless `--force`, and moves only its `generated-by`. The vendored CLI lives in `.go-getter/cli/<version>/`. Rewriting a host's hook list removes only go-getter's own hooks.

## Why

An upgrade overwrote edited guardrails, dropped a project's own hooks, and left other checkouts running the CLI an earlier version had copied.

## Tradeoffs considered

- **Hash in the manifest:** the render commands write artifacts without writing the manifest.
- **Overwrite an artifact that records no hash:** the first upgrade would lose exactly the edits this is about.
- **Cost accepted:** a project's first upgrade reports every artifact whose template changed, and `--force` takes all of them at once.
