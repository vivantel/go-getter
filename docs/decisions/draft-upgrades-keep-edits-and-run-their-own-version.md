---
id: draft-upgrades-keep-edits-and-run-their-own-version
title: An upgrade keeps hand edits and each checkout runs its own CLI version
status: active
accepted-by: sergemso
date: 2026-12-26
tags: [practice-packs, enforcement]
---

## Decision

A rendered artifact records a hash of what it says (`go-getter.rendered`), its frontmatter comments included and its line endings not; `update` leaves one that no longer matches, or that differs and records none, unless `--force`, and moves only its `generated-by` line. `reconfigure` does not: it still overwrites hand edits. The vendored CLI lives in `.go-getter/cli/<version>/`, which changes the path set by decision 0096; the runner takes a copy for whole only when it has its entry point and its `package.json`, written last. The session-start notice also reads the version of the installed plugin, and for a newer one names the command that runs that plugin's CLI. Rewriting a host's hook list removes only go-getter's own hooks.

## Why

An upgrade overwrote edited guardrails, dropped a project's own hooks, and left other checkouts running the CLI an earlier version had copied.

## Tradeoffs considered

- **Hash in the manifest:** the render commands write artifacts without writing the manifest.
- **Overwrite an artifact that records no hash:** the first upgrade would lose exactly the edits this is about.
- **Cost accepted:** a project's first upgrade reports every artifact whose template changed, and `--force` takes all of them at once.
- **Cost accepted:** an adopted project keeps its decision titled "At most none work units of one feature are claimed at once": `update` does not re-render a decision whose answer is unchanged.
