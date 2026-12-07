---
id: draft-no-release-approval
title: A release needs no approval: running go-getter release --batch is the owner's act
status: active
accepted-by: sergemso
date: 2026-12-07
tags: [hooks, enforcement, positioning]
---

## Decision

Accepted 2026-12-07 by the owner, who named the release approval a hook that sabotages the work and told the agent to delete it.

1. **`go-getter release --batch` runs without an approval.** The typed `go-getter approvals release <version> <sha>`, the chat request that stood in for it (0187, 0188), its grammar, its model reading, the claim the pre-tool hook handed the CLI, the denial of scheduled prompts that carried the phrase, and the `approvals release` verb are deleted. Nothing is recorded, spent or claimed.
2. **What still protects a release is not a person's go-ahead.** The version comes from the Conventional Commit types; the three verification layers run before anything is pushed; a checkpoint is taken before the branch is cut; the release pull request waits for CI; the CLI re-checks the default branch head before it merges and refuses if it moved while the checks ran; the CLI never tags or publishes, so the tag `v<version>` is a separate step after the merge (creating a tag is free under 0159 item 2) and the release workflow publishes from it. A failed layer leaves nothing pushed or opened.
3. **Raw production commands keep their gate.** `gh release create`, `npm publish`, repository settings and force-push stay denied for an agent by the gate of 0159 item 2 and the project's `free-channels` answer. The verb is the route: it does the release the way the checks above allow, and a person is not asked.
4. **Who may run it is the project's rule, not a second approval.** An agent runs `release --batch` when its work asks for a release, and a person runs it by typing it. A project that wants a person in the loop keeps its release pull request unmerged (a required reviewer on the release workflow, or review of the release pull request from another account), the stronger control that 0187 item 8 already named.

It supersedes 0187 and 0188 in full and amends 0155 item 2 ("a release is a human-approved gated action") and 0159 item 2 (production release needs a human) for the verb only. 0094 stands for the raw commands of item 3.

## Why

The docs say what go-getter is for. 0159: "go-getter automates first, guides second and stops a human last"; item 5 budgets at most one go-getter prompt per merged pull request; item 6 flags for removal a gate that only ever produces approvals. Fact 0040 found that most owner turns were one-word confirmations. A release approval is exactly that: the owner asked for the release by saying so, then had to say it again in a grammar (`release 0.9.0`), or type a command with a sha, because the first message was rejected. 0187 itself says it is "friction reduction, not a security boundary" (item 8): an agent that runs arbitrary code or edits the CLI is not stopped by it. On 2026-12-07 the owner wrote "release it" and "release" and was told neither counted, in a session that sat in another repository, whose request would not have reached this one at all. A gate that fails honest requests, cannot stop a hostile agent and costs a turn each time is the case 0159 item 6 removes.

## Tradeoffs considered

- **Keep the approval, loosen the phrase (any short message in the user's session):** fewer failures, still a gate that produces only approvals, still model-dependent and still bound to a session and a repository.
- **A project answer `release-approval: required | none`:** keeps the old behaviour as an option, at the price of two code paths and a gate that nobody turns on after the first week. Deleted instead; a project that wants one uses a required reviewer (item 4).
- **Cost accepted:** a mistaken or prompt-injected agent can run `release --batch` and publish a minor version of what is merged. The release is a pull request that passes the project's own checks and CI, a version number is cheap to follow with a patch, and the production publish of a package still goes through the project's own workflow and its gates (item 3).
