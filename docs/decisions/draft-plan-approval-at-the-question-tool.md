---
id: draft-plan-approval-at-the-question-tool
title: A plan is approved by the person's answer at the host's question tool, recorded by the post-tool hook
status: draft
date: 2026-12-25
tags: [coordination, hooks, enforcement]
---

## Decision

On an unapproved plan, `run-plan` asks the person with the question `go-getter plan approval-question` prints. The post-tool hook records the approval when the session is attended and the answered question is that one, unchanged, with the answer Approve. The agent still may not run `plan approve`. It amends 0155 item 1 and 0186 only in the channel.

## Why

The owner's choice on 2026-12-25: handing back a command for a yes the person can give at a prompt is a dead end. The hook, not the agent, reads the answer, as for a release asked in the chat (0187) and a grant typed there (0209). Only Claude Code's answers are read so far; other hosts keep the command.
