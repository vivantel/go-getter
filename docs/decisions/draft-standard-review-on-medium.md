---
id: draft-standard-review-on-medium
title: A light or standard review runs on the medium tier; a deep one keeps the review start tier
status: draft
date: 2026-12-26
tags: [practice-packs, model-routing, cost]
---

## Decision

`go-getter route --class review --depth light|standard` names a medium-tier model (Sonnet on Claude Code) where reviews start higher. A deep review, and a review routed without a depth, keep the review start tier of `0061-routing-start-tiers` (and of `0032-cost-routing-pack-defaults`). A plan's review step follows the depth its packet names. A second round is as deep as the whole change. `plan wave` names the model of a standard review, or of a deep one for a step with `Data:`; a diff large enough to be deep, or `Data:` on the reviewed steps, shows only in the packet. The preflight still routes a review at the start tier.

## Why

The owner's choice on 2026-12-26. In a trial of twelve reviews of small planted defects, Sonnet found all that Opus found at about half the cost (akasha, `docs/plans/evidence/reviewer-model-trial.md`). Large and cross-module diffs were not tried, so deep reviews are unchanged.
