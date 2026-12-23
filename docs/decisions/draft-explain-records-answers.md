---
id: draft-explain-records-answers
title: explain may record the answers and carries out the instructed ones; one shared protocol shapes every question to a person
status: active
accepted-by: sergemso
date: 2026-12-23
supersedes: [draft-explain-skill-and-shared-ask-protocol]
tags: [packaging, coordination, eval]
---

## Decision

Replaces point 2 (read-only) of draft-explain-skill-and-shared-ask-protocol; its points 1 and 3 to 5 stand as written there.

1. After the last wave the agent decides whether and where to record each choice (the plan under way, the brief or document under discussion, a draft decision). Recording is neither barred nor required, and no file is created just to hold the answers.
2. It carries out the answers that are plain instructions, and asks first only before an irreversible or outward-facing action. The project's gates still apply.
3. A limit an earlier skill put on its own writes (`discover`, a finished `run-plan` step) neither bars recording nor requires it. Nothing it drafts is active.

## Why

With the skill the owner had to send one more message to get answers persisted and done; the same request typed directly did both. Observed 2026-12-23: seven answers, some plain instructions, ended with nothing written or run.

## Tradeoffs considered

- **Keep read-only:** no agent ever writes an owner's choice unasked, at the cost of that extra message every time.
- **Require recording:** nothing is lost, but writes files or entries for choices not worth keeping.
- **Record only, do no work:** smaller reach, but the instructed actions still need a second message.
- **Keep an earlier skill's write limit in force:** predictable, but leaves the same extra step.
