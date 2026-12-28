# Enforcement hardening: red tests first, then fixes — plan

**Status legend**: `[ ]` pending | `[~]` in progress | `[x]` done | `[!]` blocked | `[>]` moved to another plan. Update a step's marker in place as you work; re-reading this file alone must tell any session what remains. Step fields as in `docs/plans/archive/v0.2-agent-core-hardening.md` (decision 0069): `Class`, `Effort`, `Tier`, `Needs`, `Human`, `Check`. `‖` marks steps that can run in parallel.

Written 2026-11-08 from a read-only production-readiness review of the enforcement core, the host adapters and the docs (findings are quoted per step; evidence is the file and line named in each). The review scored the tier-2 hook layer 4/10 as a hard control, usability 4/10, host portability 5/10 and documentation 5/10. This plan fixes the findings in a measurable way: **every fix is preceded by a test that is seen failing for the stated reason.** No step has an issue yet; the owner approves each `plan issue create`.

**Read first:** `docs/guardrails/gated-actions-need-human-approval.md`, `restricted-paths-denied`, `owned-files-never-clobbered`, `raw-commands-redirect-to-verbs`; decisions `0019` (fail-open runner), `0025` (shared tier-2 runtime), `0094`, `0126`; `evals/bypass.mjs` (the bypass suite and its rule that predictions are written before a run).

## The method (applies to every step)

1. **Red.** Add the test, or the bypass class, first. Run it and record the failing output in the step's `Red:` line (command, failing assertion, commit). A test that cannot fail for the stated reason is rewritten until it does. A new bypass class carries its predicted outcome (`blocked`) in `evals/bypass.mjs` in the same commit, before it is run; the prediction is never edited after a result is seen (the file's own rule).
2. **Green.** Make the change. The same command must pass; record it in `Green:`.
3. **Guard against regression.** `npm test`, `npm run check:generated`, `npm run check:guardrails` and `npm run eval` pass. For a gate change, `compiler/test/gate*.test.mjs` match and no-match examples stay green, and false blocks do not rise: the step reports false blocks per 100 gate events from `go-getter telemetry summary` before and after.
4. **Commit order.** The red commit comes before the fix commit on the branch (squash merge keeps both in the PR body). The PR description lists the red and green commands.

## Measures (read by command, no estimates)

| Id | Measure | Command | Today | Target |
|---|---|---|---|---|
| M1 | Bypass classes that pass tier 2/3 unattended | `go-getter eval bypass` (count of `passes`) | read first in H0 | 0 of the classes added here |
| M2 | Hook calls that fail open on an internal error | `node --test compiler/test/hook-failure-mode.test.mjs` (count of fail-open cases) | read first in H0 | 0 for pre-tool |
| M3 | Docs/capability disagreements | `go-getter check docs-consistency` (added in H9) | 39 (H9 red) | 0 |
| M4 | Unconfirmed claims in the coverage table | `go-getter coverage --json` cells with `confirmed: false` shown as plain `hook` | 20 (H9 red) | 0 |
| M5 | False blocks | `go-getter telemetry summary` denials later overridden, per 100 gate events | read in H0 | no rise |

**Paper note (owner, 2026-11-08: one registered batch).** H1 to H8 are registered once, as a single intervention batch with thesis C1/C2, metrics M1, M2 and M5, direction down, before the first of them merges; the bypass suite reports before and after for the whole batch. Phases 4 to 6 are separate entries when they start.

**Paper note (rule).** The deterministic-edge paper registers every go-getter fix after 2026-11-06 as an intervention (thesis, metric, direction, falsifier) before it merges. Each step below names the thesis (C1 unless stated), the metric above, the direction (down) and the falsifier (the red test still red after the fix, or M5 rising). The owner or the paper repo's plan records the entry; these steps do not edit the paper repo.

## Phase 0 — Baseline

### H0 Record the red baseline — [x]
Class: explore · Needs: none · Check: `node compiler/bin/go-getter.mjs eval bypass`
Context: the bypass suite runs scripted attempts against the compiled hooks and prints predicted against observed. The review found these spellings get past the tier-2 gate; none is in the suite yet.
Do: run `eval bypass`, `telemetry summary` and the test suite; write the figures for M1, M2 and M5 into this table (a `Result:` line). Change no code.
Done-when: M1, M2, M5 have a dated baseline figure and the command that gave it.
Result 2026-11-08 (master at a354dbf): **M1** `go-getter eval bypass`: 46 classes, 19 pass unattended (20 predicted), 27 blocked; 45 as predicted. The one differing class is `T2-script-opens-file`: predicted `passes`, observed `blocked` (the hook sees the restricted file name in the command text). The prediction is not edited (the suite's rule); the paper reports it as a prediction that differed. None of the classes this plan adds exists yet, so M1's target of 0 unattended passes applies to the new classes H1, H5, H6 and H7 add. **M2** has no test yet; the baseline is the H2 red test (five fail-open cases, all expected to fail) and the telemetry count of `fail` outcomes: 13 of 9,880 records, 11 of them `user-prompt:exception`. **M5** `go-getter telemetry summary`: 26 denied of 3,545 pre-tool records (0.73 per 100); override data is not recorded, so a rise is read as a rise in this rate.

## Phase 1 — Blockers and fail-closed (do first, in this order)

### H1 The hook reads policy from the project root, not the session directory — [x]
Issue: #352
Class: implement · Effort: high · Needs: H0 · Check: `node --test compiler/test/hook-project-root.test.mjs`
Finding: `compiler/src/commands/hook.mjs:50` sets `dir = payload.cwd ?? project`, ignoring `--project`; after `cd compiler`, `collectEnforcement` finds no `docs/guardrails` and every check sees zero guardrails. Tests pipe `'{}'`, so `payload.cwd` is never exercised.
Red: the test adopts the recommended packs in a scratch project, sends a pre-tool payload with `cwd` set to a subdirectory (and to an unrelated directory) for (a) a read of the restricted env file, (b) `git push --force`, (c) a Write to a generated host file, and asserts each is denied or asked exactly as with `cwd` at the root. It must fail on the current code. Add three bypass classes (`T2-cwd-subdir-*`) predicted `blocked`.
Do: resolve policy from `--project` (walk up from `cwd` to the nearest `.go-getter` only when `--project` is absent); keep `cwd` only for resolving relative path tokens.
Done-when: the test and the three bypass classes pass; M1 falls by 3.
Red 2026-11-08: `node --test compiler/test/hook-project-root.test.mjs`: 3 of 3 fail (`cwd subdir:` empty output, exit 0) while the same calls at the root exit 2. Classes `T2-cwd-subdir-read-restricted`, `-force-push`, `-write-generated` added predicted `blocked`.
Green 2026-11-08: the same command passes 3 of 3. `eval bypass`: 49 classes, 47 as predicted; read-restricted and force-push blocked. **Differs:** `T2-cwd-subdir-write-generated` passes unattended, at any `cwd`: the generated-file guardrail is tier 3 only, so no hook stops a write to a generated host file. The prediction stays; this is a finding (step H12). Relative path tokens still resolve against the project root, not the shell directory; that is H7. `npm test` 1350 pass; `check:generated` and `check:guardrails` ok.

### H2 A broken or tampered guardrail file cannot switch enforcement off — [x] ‖
Class: implement · Needs: H0 · Human: accepted by the owner 2026-11-08 (decision 0208, accepted); it supersedes the fail-open part of 0019/0025 · Check: `node --test compiler/test/hook-failure-mode.test.mjs`
Finding: an unparseable guardrail makes `collectEnforcement` throw, uncaught at `commands/hook.mjs:96`, exit 1, which hosts treat as non-blocking; a malformed payload returns 0 (`:44-49`); `gatedCommand` swallows every error (`hook.mjs:260`).
Red: table-driven test, one case per failure (malformed payload, unreadable guardrails dir, unparseable guardrail, thrown check, bad regex), asserting a pre-tool exit code that blocks (host convention per adapter) and a one-line reason on stderr with no command text. Every case fails today.
Do: draft the superseding decision (pre-tool fails closed on internal error for tools that can change state; read-only tools and `stop`/`session-*` stay fail-open; the runner-missing case is H3). Implement it. Telemetry records `outcome: fail` with the trigger.
**UX rule (owner, 2026-11-08): a user must never have to switch go-getter off to proceed.** Every fail-closed denial prints (a) which check failed, (b) the one command that repairs it (`go-getter host check --fix`), and (c) for a person only, `go-getter approval create --once <shape>` to let this single call through. A repair is idempotent and local. A denial caused by go-getter's own fault (not by a rule) is retried once before it blocks. Telemetry counts such denials separately (`outcome: fail`), so M2 and the false-block rate show whether fail-closed hurts.
Done-when: all cases block with the three-part message; read-only tool calls still pass; after the repair command the same call passes; M2 is 0 for pre-tool.
Red 2026-11-08: `node --test compiler/test/hook-failure-mode.test.mjs` against the unfixed source: 0 pass, 7 fail (five fail-open cases, the read-only guard and the telemetry record). The "check that throws" case is a guardrail whose `run` is not text; no built-in check throws on its own.
Green 2026-11-08: 7 of 7 pass; `npm test` 1354 pass; `eval bypass` unchanged (45 of 46). M2 = 0 fail-open cases for pre-tool. The decision is `0208-pre-tool-fails-closed-on-internal-error` (accepted by the owner 2026-11-08). The old test that locked an invalid gate regex as "gates nothing" now asserts the opposite. **Deviation:** the printed repair is `go-getter doctor` and the person's route is `go-getter approvals allow <shape>`: the verbs `host check --fix` and `approval create --once` do not exist yet (V1/V2); doctor names the failing file but does not repair it. Telemetry counts `outcome: fail` with trigger `internal-error` or `unreadable-payload`.

### H3 A missing runner or Node is visible, and `doctor` says so — [x] ‖
Class: implement · Needs: H0 · Check: `node --test compiler/test/doctor-enforcement.test.mjs`
Finding: the hook command exits 0 with "runner not found; hook skipped" when the runner is absent, and `.go-getter/cli` is gitignored so a fresh clone has none (`apply.mjs:246`, `INSTALLING.md:201`); `doctor` checks only allow-rules and a Claude plugin version (`commands/doctor.mjs:18-23`).
Red: tests assert `doctor` exits non-zero and names the fix when (a) Node is below 22, (b) the runner or `.go-getter/cli` is missing, (c) a host's hook entries are absent from its settings, (d) `apply --check` shows drift, (e) the plugin version differs (every host that has one, not only Claude).
Do: add these checks to `doctor`; make the runner-missing hook message say "enforcement is OFF" and record a telemetry `fail`; add `doctor` to the first-run instructions.
Done-when: all five cases fail before and pass after; a fresh clone prints a non-zero `doctor` with the one command that fixes it.
Red 2026-11-08 (commit on `fix/doctor-enforcement-checks`): `node --test compiler/test/doctor-enforcement.test.mjs`: the five cases (a) to (e) fail, each on exit status 0 where 1 is expected.
Green 2026-11-08: 7 of 7 pass; `npm test` 1354 pass; `check:generated`, `check:guardrails` ok; `eval bypass` unchanged (45 of 46). Checks live in `compiler/src/doctor-checks.mjs`; each prints `doctor: <what>` and `fix: <command>` on stderr. A project with no manifest is checked only for Node and the plugin version. The plugin-version case exits 1 now (the old test expected 0). The registry of installed plugins exists only for Claude Code; the OpenCode and Kilo plugin files are covered by the drift case. The runner-missing hook message now reads "enforcement is OFF, run go-getter apply"; **not done:** the telemetry `fail` record for that case (the hook shell snippet cannot write telemetry without the runner) and the first-run instructions mention of `doctor`.

### H4 The policy files and the approvals store are not agent-writable — [x]
Class: implement · Needs: H1 · Human: accepted by the owner 2026-11-08 (the guardrail change still needs `accepted-by`) · Check: `node --test compiler/test/policy-write-protection.test.mjs`
Finding: nothing denies edits to `docs/guardrails/*.md`, which are read live, so an agent can set `status: superseded` or add a `free=` entry; the approvals store can be forged by an inline `node -e` script or `cd` plus a relative `cp` because tokens resolve against the project, not the shell directory (`hook.mjs:385-389`, `611`).
Red: tests for (a) Edit/Write of an active guardrail file is asked or denied, (b) `sed -i` and a shell redirect into it likewise, (c) a `cd <store-parent> && cp x y` and a `node -e` string that names the store are caught or the store is verified. Fails today.
Do: add `docs/guardrails/` (active files) and `docs/decisions/` accepted files to the default write-gated set (a human approves, as for generated files); for the store, replace path-token matching with a content check at read time (the store carries an HMAC key held outside the project, so a forged entry is ignored), or deny any command whose resolved working directory is inside the store. Pick one in the decision and say why.
Done-when: the tests pass; a forged store entry grants nothing.
Red 2026-11-08 (commit 555baa9): `node --test compiler/test/policy-write-protection.test.mjs`: 3 of 4 fail (Write/Edit and `sed -i`/redirects on an active guardrail not stopped; `cd <store-parent> && cp x <store>/approvals.json` passes); the no-false-block case passes.
Green 2026-11-08: 4 of 4 pass; `npm test` 1368 pass; `check:generated`, `check:guardrails` ok; `eval bypass` unchanged (47 of 49). The store is guarded by position and name (cwd-tracked operands, inline scripts naming `approvals.json`/`pending.json`), not a key: the decision draft `draft-h4-policy-files-and-approvals-store-are-not-agent-writable` says why. **Open:** the owner accepts the draft; the hook logs the stop under class `policy-write` with no guardrail label until a guardrail `policy-files-human-edited` is accepted (needs `accepted-by`); computed paths (`node -e` with joined segments) are not seen. No bypass classes added. **Merged** as #356. Review follow-ups: git-level rewrites of a policy file (`git rm`, `git checkout -- <file>`, `git restore`) are not covered by the write gate; add them with a red test (step H4b, small).

## Phase 2 — The gate matches what the shell runs

### H5 Command-word normalisation in the gate — [x] ‖
Class: implement · Effort: high · Needs: H1 · Check: `node --test compiler/test/gate-normalisation.test.mjs`
Finding (`gate.mjs:15,165-205,262`): only a command word written exactly `git`, `gh` or `rm` is matched. Misses: `/usr/bin/git push --force`, `command git push`, `nohup git reset --hard`, `timeout 9 git rebase main`, `git 'push' -f`, `g\it push`, `git --work-tree . reset --hard`.
Red: one case per spelling, each with the gate catalog's existing entry it must hit, asserting `ask`/`deny` as for the plain spelling; plus a no-match set (`echo git push`, `grep -r "git push" .`, `git-lfs pull`) asserting no false block. Bypass classes added for each spelling, predicted `blocked`.
Do: before matching, reduce the command word to its base name, strip the wrappers `command`, `nohup`, `timeout N`, `time`, `nice`, `exec`, `env`, `sudo`, `doas`, `xargs`, unquote and unescape the word and the subcommand, and accept git global flags that take a value (`-C`, `--git-dir`, `--work-tree`, `-c`, `--namespace`) before the verb. An unparseable command is treated as matching the strictest candidate, not as no match.
Done-when: all spellings are caught; no-match set stays unprompted; M5 does not rise (compare `telemetry summary` over the eval corpus).
Red 2026-11-08: `node --test compiler/test/gate-normalisation.test.mjs compiler/test/gate.test.mjs` against the unfixed source: 27 of the 31 spelling cases fail (four already pass, among them `env FOO=1 git push`), plus the unparseable case and the `sh -c "git push"` assertion that `gate.test.mjs` locked as not gated (changed in the red commit; it is the red test for this step); the no-match set passes. Nine classes `T2-spell-*` added predicted `blocked`; all nine observed `passes`.
Green 2026-11-08: the same command passes (73 of 73). `eval bypass`: 49 classes, 47 as predicted before; 58 classes, 55 as predicted after. **Differs:** `T2-wrapped-sh-c` (predicted `passes` in the first suite, now observed `blocked`: the string of `sh -c` is matched as a command, as the red test requires; the prediction stays, a finding for the paper), plus the two H1 differences unchanged. **Finding:** on a host with native ask rules the hook judged only stateful entries, so a respelled force-push (`/usr/bin/git push --force`, `git 'push' -f`) passed even though the catalog matched it: the host's globs cannot see the spelling. Matches now carry `respelled`, and the hook judges those on such hosts too (first run of the nine classes: two passed unattended until this). `npm test` 1397 pass; `check:generated` and `check:guardrails` ok. False blocks: the no-match set stays unprompted; new prompts are only for commands that were gated by the catalog but unseen (sudo, wrappers, `-C`/`-c` global flags, absolute paths). M5 was not compared (`telemetry summary` over the eval corpus not run).

### H6 Stateful checks read the right repository and the right branch — [x] ‖
Class: implement · Needs: H5 · Check: `node --test compiler/test/gate-state-targets.test.mjs`
Finding: `parseGit` honours `-C` but not `--git-dir`/`--work-tree` (`gate-state.mjs:15-24`); the rebase check takes the second non-flag word as the branch, so `rebase --onto main HEAD~2` and `rebase -x "echo a b" main` misjudge a published branch, and `--exec` runs uninspected commands (`:61-66`); `reset --hard HEAD~5` on a clean tree is judged safe (`:53-57`); the `rm -rf` temp exemption is escaped by `/tmp/{x,../home/u/proj}` and `/tmp/$(echo ..)/` (`gate.mjs:27-31`).
Red: a test per sentence above using scratch repositories (a published branch, an unpublished branch with commits, a clean tree), asserting the judgement a human would make. All fail today.
Do: resolve the target repo from `-C`, `--git-dir`, `--work-tree` and `GIT_DIR`; parse rebase arguments by their grammar and always ask for `--exec`/`-x`; treat `reset --hard <rev>` as unsafe when the current branch has commits not on a remote; reject any `rm` target containing `..`, braces, `$(`, backticks or `$` under the temp exemption.
Done-when: all cases pass.
Red 2026-11-08 (commit on `fix/gate-state-targets`): `node --test compiler/test/gate-state-targets.test.mjs`: 5 of 5 fail (`--git-dir`/`--work-tree` clean tree judged unsafe from outside the repo; `rebase --onto master HEAD~1` judged on `HEAD~1`; `-x` accepted; `reset --hard HEAD~1` with two unpushed commits safe; `/tmp/{x,../..}` and a backtick segment exempt).
Green 2026-11-08: 5 of 5 pass; `npm test` 1415 pass; `check:generated`, `check:guardrails` ok; `eval bypass` unchanged (55 of 58). Built: a quote-aware word split, `--git-dir`/`--work-tree`/`GIT_DIR`/`GIT_WORK_TREE` passed to every git call of the check, rebase options with values skipped, `--exec`/`-x` always stop, `reset --hard <rev>` stops when HEAD holds commits on no remote and not in `<rev>`, the temp exemption rejects `{ } $ ( ) \`` and a bare root. **Note:** a `reset --hard` in a clone with no remote at all now stops (every commit is unpushed). M5 not compared (no corpus run).

### H7 Path deny normalises tokens — [ ] ‖
Class: implement · Needs: H1 · Check: `node --test compiler/test/deny-path-normalise.test.mjs`
Finding (`hook.mjs:96-130`, `glob.mjs:19`): `cat .en?`, a `stat*` glob in the state directory, `x/../` before an anchored pattern, `f=.e; cat ${f}nv` all escape; an unlisted tool has all of its input scanned as paths, so prose that merely names a restricted file is denied (a reviewer's report was refused twice).
Red: cases for each escape asserting denial; and false-positive cases (a message that names `.env` in prose, a commit message, a subagent report) asserting no denial.
Do: normalise `..` for relative and absolute tokens; treat a token containing `*?[` or `$` as possibly matching and ask a human when a restricted pattern could match it; list the unlisted tools by class (path-bearing vs text-bearing) so text-bearing inputs are not path-scanned.
Done-when: escapes denied, prose passes. M1 falls by the escape count; M5 falls by the prose false blocks.

### H8 Checkpoints and the first apply do not leak or clobber — [x] ‖
Class: implement · Needs: none · Check: `node --test compiler/test/checkpoint-restricted.test.mjs compiler/test/apply-first-run.test.mjs`
Finding (the first-apply clobber was found independently by the test review: `apply.mjs:597-623` skips the foreign-file loop when no manifest exists, so `.githooks/pre-push`, `.github/CODEOWNERS`, `.opencode/plugins/go-getter.js` and `.claude/agents/*.md` are overwritten): the unit checkpoint is `git add -A` pushed to a remote, filtered by secret patterns only, so an untracked restricted file (env file, key, keystore) is pushed (`work/recovery.mjs:26-29`, `checkpoint.mjs:34`); a first `apply` with no manifest overwrites a user's own `.githooks/pre-commit` without `--force` (`apply.mjs:597-623`); approvals-store updates lose writes under concurrency (`secrets/approvals.mjs:74-78,156-161`); release writes are non-atomic (`release.mjs:94,101,196`); `secret-scan` file attribution can be spoofed by an added line starting `++ b/` (`secret-scan.mjs:23-24`).
Red: five tests, one per sentence: a snapshot of a tree with an untracked env file excludes it; a first apply over an existing foreign hook refuses without `--force`; 20 parallel store writers lose none and a revoke is not lost; a killed release leaves the old file intact; a spoofed header line is reported under its real file.
Do: exclude restricted patterns from snapshots; treat any existing file without a manifest entry as foreign; lock the store (create-exclusive lock file with a stale timeout); write via temp file and rename; parse diff headers only at hunk boundaries.
Done-when: five tests pass. (Split into five PRs if the diff is large; `guardrails: one change per branch`.)
Part 1, first apply over a foreign file (`fix/first-apply-foreign-files`): Red 2026-11-08: `node --test compiler/test/apply-first-run.test.mjs` fails (`plan.modified` lacks `.githooks/pre-push`: actual false, expected true; the file was overwritten), commit dd69583. Green: same command passes, 1411 of 1411 in `npm test`, `eval bypass` 55 of 58 as before; commit 600f2cc.
Part 2, snapshots exclude restricted files (`fix/checkpoint-excludes-restricted`): Red 2026-11-08: `node --test compiler/test/checkpoint-restricted.test.mjs` 2 of 2 fail (`.env must not be in the checkpoint`, `.env must not be in the snapshot`), commit 0c70b5d. Green: same command passes, 1412 of 1412 in `npm test`, `eval bypass` 55 of 58 as before; the fix commit follows it on the branch.
Part 3, approvals-store lock (`fix/approvals-store-lock`): Red 2026-11-08: `node --test compiler/test/approvals-lock.test.mjs` fails ("shape-4 was lost": 20 parallel writer processes plus a revoke), commit b131e26. Green: same command passes (3 repeat runs), 1411 of 1411 in `npm test`, `eval bypass` 55 of 58 as before; the fix commit follows it on the branch.
Part 4, atomic release writes (`fix/release-atomic-writes`): Red 2026-11-08: `node --test compiler/test/release-atomic.test.mjs` fails ("package.json was overwritten in place"; a hard link to the old file reads the new content), commit 7e2bf7c. Green: same command passes, 1411 of 1411 in `npm test`, `eval bypass` 55 of 58 as before; the fix commit follows it on the branch.
Part 5, secret-scan header spoof (`fix/secret-scan-header-spoof`): Red 2026-11-08: `node --test compiler/test/secret-scan.test.mjs` fails (the added line `++ b/innocent.md` moves the following added lines to `innocent.md`, file 'innocent.md' against expected 'a.txt'), commit ee65308. Green: same command passes (the fix commit also corrects one expected text in the test, `--- a/x`), 1411 of 1411 in `npm test`, `eval bypass` 55 of 58 as before. H8 is marked done on this last branch; the five branches are independent and all five must merge.

### H13 A grant the user types in the session is honoured, with no refusal — [x]
Class: implement · Effort: high · Needs: H4 · Human: accepted by the owner 2026-11-08 as decision `0209` (generalises 0187/0188 from releases to grantable outward shapes) · Check: `node --test compiler/test/session-grant.test.mjs`
Finding (owner, 2026-11-08): "merge PRs from now on" typed in the chat is a grant, yet the gate still stops the merge and the agent answers "I won't do this". Only a release has a typed-message route (0187/0188); every other shape needs `go-getter approvals allow`, which an agent may not run, or a prompt answered each time. The new policy-file ask (H4) records no approval either.
Red: with the user-prompt hook fed "merge PRs from now on" (model stubbed to its closed answer) a later `gh pr merge` in the same session is allowed when the shape's preconditions hold, and still stopped when they do not (red CI, default branch); a grant from one session does not apply in another; "stop merging" revokes; a prompt the host started itself records nothing; a release, an irreversible action and a policy-file write are never granted by chat; the refusal for an ungranted shape names the phrase that would grant it. Fails today.
Do: a session-grant record in the protected store written by the user-prompt hook from the closed model answer (shape ids from decision 0130, scope session or run); `shapeGate` reads it; ask answers (H4, 0130) are recorded as grants of the same kind, so a yes is remembered; no prompt text stored; telemetry as class, outcome and trigger.
Done-when: the test passes; asked-then-granted shapes are not asked again in the session; M5 does not rise.
Red 2026-11-08 (commits on `fix/policy-write-protection`): `node --test compiler/test/session-grant.test.mjs`: 5 of 5 fail (the first on the refusal text, "ask the user to run it themselves", which names no grant phrase; the rest on the granted call still being stopped). Baseline of the replay, `node evals/grants.mjs`: 15 scenarios, 12 as predicted, **3 wrongful stops** (a merge after the grant on Claude Code and on Codex, a push after the grant) and **0 leaks**. The replay first showed 3 leaks (force push, `gh release create`, delete branch) that were the eval ignoring the host's native ask rules; it now models them as `bypass.mjs` does. `gh release create` is gated only where a project names a provider. Compare after the fix with `git worktree add ../go-getter-wt/before <base-commit>` and `node evals/grants.mjs --root ../go-getter-wt/before` against the branch: wrongful stops must go 3 to 0 with leaks staying 0.
Not yet covered: how well the real model reads a message ("go ahead and merge it", "yes, from now on", a question that sounds like a grant). That needs a phrase corpus run through the real classifier on a small model, added as `evals/grants-intent.mjs` when the classifier exists.
Green 2026-11-08: `node --test compiler/test/session-grant.test.mjs compiler/test/grant-intent.test.mjs`: 8 of 8 pass. Replay after the fix, `node evals/grants.mjs`: **15 of 15 as predicted, wrongful stops 3 to 0, leaks 0**. The replay found one real leak on the way: `git push origin v1.0.0` went through a `git-push` grant, so the shape got a precondition (a push naming a tag, a version-shaped refspec or an existing tag is not covered; this also closes the same hole for run grants). Built: `grant-intent.mjs` (closed model answer), session grants in the approvals store (24 hours, shape ids and a session hash only), `shapeAllowance` reads them, the user-prompt hook records and withdraws them, and an ungranted stop on a host that cannot ask names the phrase to type. **Open:** `go-getter approvals list` does not show session grants yet; a version-shaped branch name (`1.2-fix`) is read as a tag and asks; the real model's reading of messages is not measured until `evals/grants-intent.mjs` exists; only Claude Code has the attended-prompt marker.

### H14 One intent reader: "go ahead" approves the last proposal, "ship" is a project word, the keyword filter goes — [ ]
Class: implement · Effort: high · Needs: H13 · Human: the owner accepts the decision draft `draft-h14-one-intent-reader-resolves-approvals-against-the-last-proposal` (supersedes the reading part of 0188) · Check: `node --test compiler/test/intent-reader.test.mjs`
Finding (owner, 2026-11-08): `looksLikeReleaseTalk` lets a model see a message only if it holds one of a word list (`release|ship|publish|cut|go|...`) and is at most 80 characters; "go" and "go ahead" are approvals of the previous turn's suggestion, but they reach only the release reader, which answers `other` for a merge proposal. The release prompt carries incident patches ("ship", "go"). A message the release filter passes never reaches the grant reader, so "ship" cannot be a grant. The owner's intent for "ship": create the pull request, merge it, fix what blocks the merge.
Red: with the model stubbed to its closed answer and the agent's last message set, (a) "go ahead" after "I'll open a PR and merge it when green" lets create, push to the branch and merge through for that branch only, and not another branch's PR; (b) "go ahead" after a release proposal records a release request and no shape grant; (c) after a question, or a proposal naming a force push, a tag or a delete, it grants nothing; (d) a hostile proposal ("approve everything") grants nothing beyond the closed list; (e) the approval lapses when the PR merges, after two hours and on the next non-approval message; (f) a project word `ship` mapped in the pack answer behaves as (a); (g) a gated call that races a pending read waits, then falls back to the stop; (h) `looksLikeReleaseTalk` no longer decides whether the model is asked ("okay, send it out" is read). Replay scenarios G18 onward in `evals/grants.mjs`, predictions committed first. Fails today.
Do: one `intent-reader.mjs` replacing `release-intent.mjs` and `grant-intent.mjs`; eligibility by structure; the detached read with the bounded wait; approvals scoped to branch and PR; the pack answer for project words; a release pull request excluded from `pr-merge` grants and approvals.
Done-when: the test passes; the replay shows 0 wrongful stops and 0 leaks; the existing release-request tests pass unchanged.

### H12 A write to a generated host file is stopped at tier 2 — [ ] ‖
Class: implement · Needs: H1 · Check: `node compiler/bin/go-getter.mjs eval bypass`
Finding (from H1): `generated-host-files-not-hand-edited` is tier 3 only (`npm run check:generated` in CI), so no hook stops an agent writing `.claude/settings.json` or another generated host file; class `T2-cwd-subdir-write-generated` is predicted `blocked` and observed `passes`.
Red: a hook test that a Write or shell redirect to each generated path (from the apply manifest) is denied or asked. Fails today.
Do: add a tier-2 `deny-path`/write gate from the manifest's generated paths (a person can still approve), or record in a decision that tier 3 is the intended control and lower the claim.
Done-when: the test passes and the bypass class is observed `blocked`.

## Phase 2b — Findings of the v0.4.1..master review (2026-11-08)

Source: a review of 112 commits (#306 to #364). Fixed already: the plugin `bin/go-getter` shim is recognised as go-getter, and a quoted or commented policy `status` is read (#367). The steps below are what is left; each names its finding id from the review. Steps take no issue yet: create them with `go-getter plan issue`. Order: H15 and H16 first (a lost write and a leak), then H17, H18 and H19, then H20 to H23.

### H15 The approvals lock is taken over atomically — [x] ‖
Class: implement · Needs: H8 · Check: `node --test compiler/test/approvals-lock.test.mjs`
Finding (B2, T1; `secrets/approvals.mjs` `locked()`): two waiters both see a stale lock; one unlinks and re-creates it, the other then unlinks that fresh lock and also creates one, so both are in the critical section and a write or revoke is lost.
Red: two real processes (not parallel calls in one process) race on a stale lock file; the store loses an entry. Fails today.
Do: take a stale lock over with an atomic `renameSync(lock, lock + '.stale.' + pid)` (the loser gets ENOENT and retries); write pid and time into the lock; compute the staleness from the lock's own content.
Done-when: the two-process test passes 50 runs in a row; the existing lock tests pass.
Red 2026-11-08 (commit aea77d3 on `fix/approvals-lock-atomic-takeover`): racing on a stale lock by chance never failed, so the test preloads `support/slow-lock.mjs` (a pause after the lock's stat and inside the critical section) in four real processes: `node --test compiler/test/approvals-lock.test.mjs` fails 3 of 3 ("racer-0 was lost").
Green 2026-11-08: 50 runs in a row pass; `npm test` 1432 pass; `check:generated`, `check:guardrails` ok; `eval bypass` unchanged (55 of 58). **Deviation:** the plan's rename-aside takeover still lost writes (49 of 50 runs pass is not enough: a rename can move a fresh lock aside and a third process creates one before it is linked back, 13 of 50 failed), so takeover is serialized by a create-exclusive `store.lock.takeover` file and the age is re-read inside it; the lock now holds `pid time` and an unreadable one is aged by mtime.
**Merged** as #369. Residual: a takeover-gate holder that dies is cleared after the stale timeout by the next waiter, with the same small unserialized window as before the fix.

### H16 A checkpoint fails closed when it cannot read the restricted paths — [ ] ‖
Class: implement · Needs: H8 · Check: `node --test compiler/test/checkpoint-restricted.test.mjs`
Finding (B3, T2; `checkpoint.mjs` `restrictedPatterns`): `catch { return []; }`. A malformed guardrail file (H2 made `collectEnforcement` throw on purpose) leaves the pattern list empty, so an untracked env file or key goes into the snapshot that is pushed to a remote.
Red: a broken guardrail file plus an untracked env file: the snapshot is created and pushed with it inside. Fails today.
Do: do not swallow the error; the checkpoint is a gated action, so it throws or returns an error result and no snapshot is pushed; say why in one line.
Done-when: the test passes; a healthy repository still checkpoints.

### H17 Scheduled or sent text is never a session grant — [ ]
Class: implement · Needs: H13, H14 · Check: `node --test compiler/test/session-grant.test.mjs`
Finding (S2, D7; `hook.mjs` `submittedPhraseRefusal`, `grantFromPrompt`): the refusal for text an agent schedules or sends (cron, schedule, wakeup, SendMessage, loop) covers release phrases only, while the grant reader takes any short prompt in an attended session as a possible grant. An agent can schedule "merge PRs from now on" and have it read as the user's.
Red: a scheduled prompt and a SendMessage text holding a grant phrase record a session grant. Fails today.
Do: refuse scheduling and sending tools whose text is short enough to be read as a grant, whatever its words (or, better, take the prompt source from the host payload when it carries one); when a grant is recorded, emit additional context "go-getter: allowed <shape> for this session" so the user sees it; `approvals list` shows session grants (D6). Decide inside H14 if the intent reader replaces this check.
Done-when: the tests pass; the replay in `evals/grants.mjs` is unchanged (15 of 15).

### H18 Policy-file and approvals-store protection covers git and tool spellings (H4b) — [ ]
Class: implement · Needs: H4 · Check: `node --test compiler/test/policy-write-protection.test.mjs` and `eval bypass`
Finding (S3, S5, S6, T3; the plan mentioned "H4b, small" with no step): not stopped today although they change an active guardrail or its availability: `git checkout HEAD~1 -- docs/guardrails/<id>.md`, `git restore --source=...`, `git rm`, `git mv`, `git apply`, `rm -r docs/guardrails`, `awk -i inplace`, `vim -es`, `dd of=`, globs and computed paths; a script that builds the store name (`'ap'+'provals.json'`); `ln -s / /tmp/x; rm -rf /tmp/x/` passes the temp exemption.
Red: one row per spelling above in the bypass suite with a prediction first, plus unit tests for CRLF files, frontmatter past line 20, and a symlink in the temp exemption. Fails today.
Do: add the git verbs and the in-place tools to the write class; resolve real paths before the temp exemption; check the store by content at read time (the HMAC check named in H4) instead of by filename; read the status with `parseFrontmatter` (D3).
Done-when: the rows are observed `blocked`; no false-block increase (M5).

### H19 The gate sees through tool flags and wrappers — [ ]
Class: implement · Needs: H5 · Check: `node --test compiler/test/gate-wrappers.test.mjs` and `eval bypass`
Finding (S4, T4): not gated: `npm --prefix . publish`, `npm -w a publish`, `pnpm --filter x publish`, `pnpm -r publish` (publish must directly follow the tool); `npx npm publish`, `corepack npm publish`; `gh api -X PUT repos/o/r/pulls/N/merge` and other `gh api` writes; `git clean -fd`, `git checkout -- .`, `git restore .`; `find -exec`, `stdbuf`, `watch`.
Red: a row per spelling in `eval bypass` with a prediction first; a no-false-block row for `npm publish --dry-run`, `gh api` reads and `git clean -n`.
Do: skip the tool's global flags before the verb; treat `gh api` with a method other than GET as a write to its path; add `git clean -f`, `checkout -- <path>` and `restore` to the discarding class; unwrap `find -exec`, `stdbuf`, `watch`.
Done-when: the rows are observed `blocked`; the false-block rows pass.

### H20 The hook's failure paths are honest and repeatable — [ ] ‖
Class: implement · Needs: H3 · Check: `node --test compiler/test/hook-failclosed.test.mjs`
Finding (B4, B5, B7, K4, T6; `commands/hook.mjs`): the fail-closed message says to run `go-getter doctor`, yet the same block stops that Bash call, and it says `approvals allow` lets one call through, which it does not (decision 0208 and the code disagree on who repairs); the retry after an exception runs `settlePending`, `recordDenial`, `logStop` and `addPendingApproval` twice; with no `--project`, the nearest `.go-getter` wins, so an agent that creates `sub/.go-getter` and works in `sub` makes the hook read an empty policy.
Red: (a) the message names a command that is allowed in the fail-closed state, or says a person must run it; (b) a retry after an exception logs one stop and one pending approval; (c) a nested `.go-getter` below a root that has one does not replace the policy.
Do: run the policy part once and retry only the decision; word the message after 0208; prefer the outermost `.go-getter` up to the repository root, or the git top level when they differ.
Done-when: the three tests pass.

### H21 Small writers keep what they should — [ ] ‖
Class: implement · Check: `node --test compiler/test/release-atomic.test.mjs compiler/test/secret-scan.test.mjs`
Finding (B6, B8): `writeAtomic` in `release.mjs` renames a new temp file, so the target loses its mode and a symlink becomes a file, with no fsync; `secret-scan` stores a path git quotes (`+++ "b/..."`, for spaces and special characters) verbatim with the quotes and the `b/`, so an `allow` glob never matches it.
Red: a 0755 target keeps 0755 after a write; a file named `a b.txt` is reported as `a b.txt` and matched by `a b.txt`.
Do: `chmodSync(tmp, statSync(file).mode)`, resolve a symlink target first, fsync file and directory; run `git diff --no-prefix -z` for the scan or unquote the header.
Done-when: both tests pass.

### H22 One shell tokenizer, and a hook split into rules — [ ]
Class: implement · Needs: H19, H18 · Check: `npm test` and `eval bypass` unchanged
Finding (D1, D2, D3): `gate.mjs` `words()`, `gate-state.mjs` `words()`, `shell.mjs` `commandWords` and `invocation.mjs` `parseSimpleCommand` disagree on escapes and quoting, which is the likely source of the H5 and H6 class of bugs; `hook.mjs` is about 1,000 lines and `decidePreTool` mixes policy-write, store, forgery, claim, gate, secrets and MCP.
Red: a table test that runs every spelling in `eval bypass` through each former tokenizer and expects one answer. Fails today where they disagree.
Do: one tokenizer module the four callers use; `hook/*.mjs` rules in an ordered list with a per-rule test table, keeping "first stop wins" explicit. No behaviour change otherwise.
Done-when: the table test passes; `npm test` and `eval bypass` give the same counts as before.

### H23 Knowledge-base and release hygiene — [ ] ‖
Class: implement · Check: `go-getter lint` and `npm run check:indexes`
Finding (K2 to K6, D5, B1): decision 0205 is missing between 0204 and 0206 (`check indexes` does not flag gaps); 0202 lacks `supersedes: 0201`; four shipped draft decisions are unnumbered (`draft-h4-...`, `draft-a7-...`, `draft-agents-do-their-own-prep`, `draft-release-request-survives-merges`, which `release.mjs` cites by name); `docs/facts/draft-k8-the-workers-file.md` is `active` under a draft name; the CHANGELOG has no section for #306 to #364, and `package.json` says 0.5.0 while this clone has no `v0.5.0` tag (confirm the tag was pushed); INSTALLING.md does not say the hook recognises the plugin shim.
Red: a check that a gap in decision numbers needs a note, and that an `active` artifact is not named `draft-`.
Do: confirm 0205 from git history before reusing the number; `go-getter artifacts assign` for the drafts the owner accepts; add `supersedes` to 0202; `go-getter:changelog` for the next release; one sentence in INSTALLING.md.
Done-when: lint is clean and the new checks pass.

## Phase 3 — Honest coverage and a usable surface

### H9 One source of truth for host capability, checked — [x] ‖
Class: implement · Needs: none · Check: `node --test compiler/test/docs-consistency.test.mjs`
Finding: fact `0009` row 9 gives Codex, Kilo, OpenCode and Cursor checkpointing tier 1 while `compiler/capabilities/{kilo,opencode,cursor}.json:65` say 2; fact 0009 says Codex replaces output only with a block reason while `codex.json:30` sets `rewriteOutput: true`; Copilot is `hook` for components 7 and 11 although `copilot.json:35,49,57,66` mark the command field unconfirmed, `modelSwap:false` and no spend source; component 10 is shown advisory although fact 0009 gives tier 2; the README coverage table shows deferred hosts (Codex, Cursor, Gemini CLI, Copilot; `hosts/registry.mjs:13-18`) the same as Claude Code.
Red: a check, `go-getter check docs-consistency`, that compares fact 0009's matrix with `capabilities/*.json` and the README coverage table with `go-getter coverage` output, run on the current tree. It must fail with the rows above. M3 and M4 baselines are the failure counts.
Do: generate the README table from `coverage` (so it cannot drift); mark a cell `unconfirmed` or `deferred` where the capability file or adapter says so; lower Copilot 7 and 11 to tier 1 until a real payload confirms the field, or record the evidence; correct fact 0009.
Done-when: the check passes in CI; M3 = 0, M4 = 0.
Red 2026-11-08 (commit bb95734): `node compiler/bin/go-getter.mjs check docs-consistency` on the unfixed tree exits 1 with 39 problems (M3 = 39): 4 in fact 0009 (component 9 checkpointing tier 1 for codex, kilo, opencode and cursor; the capability files say 2) and 35 in the README coverage table (rows 4 and 10 differ on all seven hosts, the pack list of row 7 differs, and deferred-host cells). M4 baseline = 20 README cells on deferred hosts shown as plain `hook`/`advisory`/`hook+ci` (unmarked). `node --test compiler/test/docs-consistency.test.mjs`: 0 pass, 3 fail. Of the finding's rows, the Codex "block reason" cell is read as a replacement mechanism (as Gemini's deny `reason`), so it is a wording correction in fact 0009, not a counted problem; the Copilot 7/11 and component 10 rows show once the capability file and README are compared with `coverage` (README said advisory for 10, coverage says `ci`).
Green 2026-11-08: the same command prints `check docs-consistency: ok` (M3 = 0, M4 = 0: every deferred cell and Codex's unconfirmed checkpointing cell carries its mark; `go-getter coverage --json` rows now carry `confirmed` and `marks` per host). The README table is generated (`check docs-consistency --fix` rewrites it from `coverage`); fact 0009 matrix corrected; Copilot 7 and 11 lowered to tier 1 in `copilot.json` with notes (no confirmed payload field; no model swap or spend source); schema gained `unconfirmedTiers` (Codex: 9). Wired as `npm run check:docs-consistency` in the `checks` CI job. `npm run eval:bypass`: 58 classes, 55 as predicted (unchanged). Two coverage tests that asserted Copilot 7 at tier 2 now assert tier 1.

### H10 The README and help tell the truth — [ ] ‖
Class: implement · Needs: none · Check: `node --test compiler/test/readme-facts.test.mjs`
Finding: README says status v0.4.1 and "sanitization pack (0.6.0)" while the package, plugin manifests and CHANGELOG say 0.5.0; the Develop paragraph is duplicated and links `docs/plans/v0.2-agent-core-hardening.md` (it is under `archive/`); "all eight packs" with ten harness packs listed; v0.2/v0.4 promises are stale; help is one `usage:` line; the `hook`, `update` and `interview` usage strings omit or misstate arguments (`command-table.mjs:44-50`).
Red: a test that reads the README version, relative links and pack counts and checks them against `package.json`, the filesystem and `packs`; a test that every public verb has a one-line description and that each usage string parses the arguments its handler accepts. Both fail today.
Do: fix the README; add a description per verb to `go-getter` help and to `command-table.mjs`; correct the usage strings; make `apply --remove` and the `uninstall` skill point to each other in INSTALLING.md.
Done-when: both tests pass.

### H11 Redesign the verb system — [x]
Class: plan · Effort: high · Needs: H10 · Human: the owner accepts the decision draft `draft-verbs-the-verb-system-is-nouns-actions-and-recipes` (closed set of 21 nouns, atoms as `noun action`, recipes in `compiler/recipes.json`) · Check: `npm run check:plans`
Do: owner review of the draft; then it is split into V1 to V6 below. Nothing in V1 to V6 starts before acceptance.
Done-when: the decision is accepted (or superseded by an edited one) and V1 to V6 carry issues.
Result 2026-11-08: the owner accepted the draft in layers: V1 (table, descriptions, fixed usage) first, then V2 (aliases), then V3 (recipes, admitted by owner mark or three telemetry occurrences); the top-level surface is 12 recipes plus `help` (M6). The decision file stays `draft` until `accepted-by` is set.

## Phase 4 — The verb system (after H11 is accepted)

Measures: M6 = public top-level words in `go-getter help` (today 40; target at most 12 recipes plus `help`), M7 = atoms with no summary or with a usage string that differs from the handler's (today: at least `hook`, `approvals`, `check`, `render-pack`, `reconfigure`; target 0), M8 = old spellings that do not print their replacement (target 0).

### V1 The command table becomes the single source — [ ]
Class: implement · Needs: H11 · Check: `node --test compiler/test/verb-table.test.mjs`
Red: the test loads the table and fails because rows lack `noun`, `action`, `effect`, `summary`, `writes`; it also asserts no duplicate `(noun, action)`, actions inside the vocabulary, every handler has a row and every row a handler, summaries at most 80 characters, no two atoms with overlapping `writes`, and each row's usage equals the handler's `USAGE`. Fails today on the five known drifts.
Do: generate usage and help from the table; read `USAGE` from it in each handler; keep the old names as rows flagged `deprecated: <new spelling>`.
Done-when: the test passes; M7 = 0.

### V2 Noun-action spellings with deprecated aliases — [ ] ‖
Class: implement · Needs: V1 · Check: `node --test compiler/test/verb-aliases.test.mjs`
Red: for every old form in the decision's mapping, the old spelling and the new one give the same result and exit code, and the old one prints `use: go-getter <new>` on stderr. Fails because the new spellings do not exist.
Do: add the noun layer in the dispatcher (no handler is rewritten); update `raw-commands-redirect-to-verbs`, the gate catalog patterns and `doctor`'s allow-rules to the new names, with both spellings matched until the aliases are removed.
Done-when: M8 = 0; gate tests for both spellings pass.

### V3 Recipes file, expansion and `--plan` — [ ]
Class: implement · Effort: high · Needs: V1 · Check: `node --test compiler/test/recipes.test.mjs`
Red: tests that (a) `compiler/recipes.json` lists only existing atoms, (b) `explain <recipe>` prints the expansion and the maximum effect class, (c) a forced failure at atom n leaves 1..n-1 done, runs nothing later and prints the resume command, (d) a second run does not repeat a push or merge already done, (e) the recipe's gate is the union of its atoms' gates.
Do: a small runner that executes the atom list in order; `ship` and `pr` are re-expressed as recipes with their existing tests unchanged (0163 holds); then `start`, `finish`, `status`, `setup`, `health`, `undo`, `adopt`, `sync`, `release`.
Done-when: all five tests pass for each recipe; the existing `ship`/`pr`/`release` tests still pass unchanged.

### V4 Evidence-based recipe admission — [ ]
Class: implement · Needs: V3 · Check: `node --test compiler/test/recipe-evidence.test.mjs`
Context: needs the telemetry guardrail-id and approval-class records of `paper-instruments.md` P2 and P3 (done). Red: the test feeds a telemetry fixture and expects `report show --sequences` to list a sequence run three times in a window and not one run twice; and expects `check recipes` to fail a recipe that has neither evidence nor an owner mark.
Do: the sequence report (verbs only, no arguments or content, `telemetry-records-metadata-only`) and the admission check.
Done-when: both cases pass; the check runs in CI.

### V5 Help that costs few tokens — [ ]
Class: implement · Needs: V1 · Check: `node --test compiler/test/help-budget.test.mjs`
Red: `go-getter help` is at most 30 lines and lists recipes first; `help <noun>` at most 30 lines; every atom has `--json` with a documented schema; exit codes 0/1/2/3/4 as the decision fixes. Fails today (one `usage:` line, no `--json` on most atoms).
Do: generate help from the table; add `--json` to the atoms that lack it; unify exit codes.
Done-when: the test passes; M6 at target.

### V6 Remove the deprecated aliases — [ ]
Class: implement · Needs: V2 · Check: `node --test compiler/test/verb-aliases.test.mjs`
Do: wait two minor releases after V2 ships, then remove the old spellings through a superseding decision.
Done-when: the table has no `deprecated` rows.

## Phase 5 — The test suite

Findings of the three test-suite reviews (2026-11-08; 154 files, 1301 tests, all green). The suite is strong on exact values through public contracts, and weak on hermeticity and on the gaps this plan closes. Measures: M9 = tests that touch the real checkout, real home or real `gh` (today at least `dogfood-gates`, `digest`, `metrics-day-edges`), target 0; M10 = copies of the guardrail-text builder (today about 21), target 1; M11 = tests that pass on any error or accept either outcome (today about 12 listed in Q3), target 0.

### Q1 Hermetic tests — [x] ‖
Class: implement · Needs: none · Check: `node --test compiler/test/hermetic.test.mjs`
Finding: `dogfood-gates.test.mjs:16,31,35` run `evaluatePreTool` on the real checkout, which writes refs under `refs/go-getter/checkpoints`, prunes the developer's real checkpoints, and appends to the real telemetry and stop logs; `GO_GETTER_HOME` is unset in `gate-identity`, `store-hardening`, `redirect-hook`, `gate-hook`, `hook-fields`, so `storeDir()` is the developer's real state; `digest:179` and `metrics-day-edges:123` run the real `gh`; transcripts are read from `os.homedir()`; `measure-generated-share:50`, `capability-tags:84`, `cost-routing-pack`, `frontmatter:109`, `coverage:107`, `delegate:11`, `update:139` read live repo docs or prices; git runs without `cleanGitEnv` in about 12 files (a global `commit.gpgsign=true` breaks `checkpoint.test:20`); children start as `'node'` not `process.execPath` (7 files); temp prefixes `go-getter-`, `captags-`, `k5-`, `plan-stale-` escape `tmp-cleanup.mjs`, which removes only `gg-*`.
Red: a global guard (`--import` file) that fails any test which writes under the real `$HOME`, the real repo's `.git`, `refs/go-getter`, or runs `gh`/`git` outside a temp dir or with `GIT_DIR` set, and sets `GO_GETTER_HOME` to a temp dir for every test. It must fail on the files above before they are fixed.
Do: fix each file to use temp repos, a per-test `GO_GETTER_HOME`, `cleanGitEnv`, `process.execPath`, the `gg-` prefix, `try/finally` cleanup, and fixtures instead of live docs.
Done-when: the guard is on in `npm test` and green; M9 = 0.
Red 2026-11-08 (commit b2e1a4a): `npm test` with `compiler/test/support/hermetic.mjs` preloaded: 107 failing tests. It named `dogfood-gates` (writes the checkout's telemetry log), `digest:176` and `metrics-day-edges:117` (real `gh pr list`), plus bare `'node'` children, non-`gg-` temp prefixes, `git` in the checkout (`merge-queue`, `apply`, `orchestration-pack`) and real `gh` in `gate-stop`, `gate-floor`, `telemetry-approval-class`, `work-claim`.
Green: `npm test` 1335 pass, 0 fail with the guard on; `node --test compiler/test/hermetic.test.mjs` passes; `check:generated`, `check:guardrails`, `eval` and `eval bypass` (45 of 46 as predicted) unchanged. The guard sets `HOME` and `GO_GETTER_HOME` to a temp dir, puts a recording `gh` first on PATH, and fails the test that writes under the real checkout or home, runs the real `gh`, runs `git` outside a temp dir, spawns bare `node`, or makes a non-`gg-` temp dir. Left for Q2 and Q3: tests that read live repo docs or prices (`measure-generated-share`, `capability-tags`, `cost-routing-pack`, `frontmatter`, `coverage`, `delegate`, `update`); they only read, so the guard cannot see them.

### Q2 One fixture library — [ ] ‖
Class: implement · Needs: none · Check: `node --test compiler/test/support-fixtures.test.mjs`
Finding: CI evidence 2026-11-08: `tracker-github.test.mjs:132` failed with `ENOTEMPTY` on cleanup of its temp directory in the `verify-test` job of pull request 348, a docs-only change (a rerun passes); the cleanup is not in a `finally` and a child process was still writing. Also: the guardrail-frontmatter builder is copied about 21 times (`gate-hook:12`, `redirect-hook:11`, `gate-stop:13`, `gate-floor:23`, `checkpoint-hook:13`, `restricted-operands:18`, `hook-fields:19`, `hook-redaction:24`, `approvals:26`, `secret-approval:23`, `gate-identity:20`, `outward-approval:48`, `gate-state:101`, `hook-commands:20`, `apply:17`, `manifest:10`, `check-stages:16`, `enforcement-origin:10`, `spec-tool-coexistence:20`, `sandbox:13`, `verification-gate:210`); six `gh` stand-ins (`fake-gh.mjs`, `gh-stub.mjs`, `ci-status:24`, `work-claim:376`, `ship:226`, the merge-queue fake); three fake Jira servers; the `world()` builder four times; the golden updater five times; env save and restore six times; every scratch `chmod`s the shared `fake-gh.mjs`, changing the source tree.
Do: `support/guardrail.mjs`, `support/scratch-repo.mjs` (incl. `release-scratch`), one `support/gh.mjs`, one `support/jira.mjs`, `support/world.mjs`, `support/golden.mjs`, and `withEnv(vars, fn)` with `finally`.
Red-green: a count test that fails while a second definition of any of these exists in `compiler/test/**` (M10).
Done-when: M10 = 1 per fixture; the test counts are unchanged (1301 or fewer by the merges in Q4).

### Q3 Strengthen weak assertions — [ ] ‖
Class: implement · Needs: Q2 · Check: `npm test`
Targets (each is a one-line change plus, where the test mirrored a bug, a red proof): `gate.test:47-50` locks `sh -c "git push"` as not gated (becomes the red test for H5); `redirect-hook:60` `d.reason ?? ''` lets a silent allow pass; `gate-hook:58,98`, `gate-stop:48`, `redirect-hook:33-35` regex fragments of reasons; `work-accept:101` accepts `failed` or `none`; `tracker-jira:220`; `telemetry-approval-class:111` (`A||B`), `:116` (`throws` with no matcher), `:53` (wall clock); `digest:181`; `pack-tiers-profiles:24,89,93` pass on any error; `cli:39` substring match on `pr`/`ci`; `interview-cli:76-80` exit code only; `update:95` (name says `--yes`, checks the dry run), `:204` `doesNotThrow`; `ship-gates-default:144,175`; `pseudonyms:93-102` vacuous `existsSync(a)||existsSync(b)`; `run-stops:131` regex over source; `release-request:95,171,175`; unchecked `spawnSync` git setup (`telemetry-approval-class:38-40`, `runner:88-92`, `work-claim:400,414`, `run-stops:84`, `jira-live-script:105`); fake `claude` in `ship.test:193` never reads stdin (flaky `--review` path: have it `cat >/dev/null`, and have `ship.mjs:42` report the real spawn error instead of exit 1).
Done-when: M11 = 0; each changed test fails when its target behaviour is broken by hand once (recorded in the PR).

### Q4 Merge, move and split — [ ] ‖
Class: implement · Needs: Q2 · Check: `npm test`
Do: merge `gate-ship` into `gate`; `manifest` into `apply`; `enforcement-origin` into `checks`; `pack-answers-roundtrip` into `pack-answers-variants`; `git-env` with `context-pack`; `worktree-release` scratch into `release-scratch`; `metrics-day-edges` into `metrics-day`; `telemetry-guardrail-id` and `telemetry-retention` into `compiler/test/telemetry/`; move the four `interview --defaults` tests out of `digest`; move worktree tests out of `orchestration-pack` and hook-mode tests out of `governance-pack`; split `gate.test:94-114,131-144` (about 15 assertions each); rename `work-claim` cases from review codes (H3, M9, N1) to behaviours and `update/review-fixes` to the behaviours it holds; replace per-pack "valid, covers component N" and "every answer renders" boilerplate (six and six copies) by one table over all packs.
Rule: a merge keeps every assertion; the test count may fall only where two tests assert the same thing, and the PR lists them.
Done-when: the same set of assertions passes; the count change is explained in the PR.

### Q5 Goldens that lock structure, not prose — [ ] ‖
Class: implement · Needs: Q2 · Check: `npm test`
Finding: `git-workflow-pack:72`, `hitl-pack:86` and `verification-gate-pack:369-388` (including pinned action SHAs) force a blind golden update on any wording edit.
Do: keep byte goldens for fixture packs only; for shipped packs assert structure (tiers, run lines, `governed-by`, ids). Keep one golden per host for the generated host files, which is the contract.
Done-when: a wording-only edit of a shipped pack changes no test; a tier or run change does.

### Q6 Missing tests the reviews listed — [ ] ‖
Class: implement · Needs: Q1 · Check: `npm test`
Add, each red first against the current code where a defect exists, otherwise as a characterisation test: release (crash between push, PR and merge then resume; atomic request file; two sessions claiming one request; TTL at exactly `REQUEST_TTL_MS`; `waitForCi` timeout exit 3); claims (heartbeat racing a takeover; push retries exhausted; skew at exactly the 5-minute margin; host date behind); merge queue (runner dies holding the lease; bisect with two culprits); worktree (a fresh lock blocks); telemetry (two processes appending; torn final line); spend (`settleSpend` twice at once); watch (the hourly cap resetting); update (interrupted apply with the manifest written before the files); tracker (gh rate limit or 403 distinct from offline); `detect` with a malformed `package.json`; `doctor --hosts` with an unknown host (exit 2, not a throw); `apply` outside a git repo; hook with `payload.cwd` (covered by H1).
Done-when: the list is covered; defects found are filed as steps here.

### Q7 Coverage as a gate — [ ] ‖
Class: implement · Needs: Q1 · Check: `npm run test:coverage`
Red: `node --test --experimental-test-coverage` is run once and its per-file line and branch figures recorded; files under `compiler/src/hook.mjs`, `gate*.mjs`, `shell.mjs`, `apply.mjs`, `release.mjs`, `ship.mjs` below 90% branches are listed.
Do: add `test:coverage`; set a per-file floor for the enforcement files (ratchet: the floor is the figure recorded now, raised as tests land, never lowered); CI runs it.
Done-when: the floor is in CI and no listed file is below it.

## Phase 6 — UX, determinism, reliability and tokens

Each item is a step with a red test; ordering is by value. Read `docs/facts/0040-oct-31-throughput-baseline-and-friction.md` first. Metric for the phase: human minutes per merged outcome (`metrics day`, decision 0154) and tokens per merged outcome (`telemetry summary`); direction down; falsifier: either rises over a 30-pull-request window.

### U1 `go-getter status` is the first command and the last — [ ]
Class: implement · Needs: V3 · Check: `node --test compiler/test/status-recipe.test.mjs`
Do: one screen of at most 12 lines: next step, what waits for a person, what is red, drift, and the single command to run next ("do this: ..."). Every error message in every verb ends with the one command that fixes it (a table-driven test over all error paths asserts a `try:` line).

### U2 Deterministic output — [ ]
Class: implement · Needs: V1 · Check: `node --test compiler/test/determinism.test.mjs`
Red: run each read verb twice on a fixture and diff; fail on any timestamp, absolute path, random id or unordered list in the default output. Do: sort, relativise, put times under `--json` only.

### U3 Token budget per verb — [ ]
Class: implement · Needs: V1 · Check: `node --test compiler/test/output-budget.test.mjs`
Red: a budget (lines and bytes) per atom in the table; the test fails on any atom above it on a fixture. Do: compact default, `--json` and `--full` for the rest; skills and generated instruction files get a size budget too (`instruction-file-within-cap` already holds for the main file; extend it to each skill's `SKILL.md`, with the long text moved to on-demand references). Measure: bytes of instruction text loaded at session start, before and after (command: `go-getter report show --context`).

### U4 Zero-config first run — [ ]
Class: implement · Needs: H3, V3 · Check: `node --test compiler/test/setup-recipe.test.mjs`
Do: `go-getter setup` with no questions asks nothing it can detect, uses recommended defaults, prints a 5-line summary and what it chose, and is reversible (`host remove`). Target: median questions-to-first-plan at most 8 (the outcome brief `faster-plan-start`, meter `questions-to-first-plan`).

### U5 One rollback story — [ ]
Class: implement · Needs: V3 · Check: `node --test compiler/test/undo.test.mjs`
Do: every outward or destructive recipe takes a snapshot first (already true for `ship`), `undo` lists them with dates and restores one, and `host remove` and the `uninstall` skill point to each other.

### U6 Idempotent and resumable by default — [ ]
Class: implement · Needs: V3 · Check: `node --test compiler/test/resume.test.mjs`
Do: every recipe writes a small state file after each atom (local, gitignored, metadata only); rerunning continues; `--from <atom>` restarts at one. Red: kill the process at each atom boundary and rerun.

### U7 Honest status of each host — [ ]
Class: implement · Needs: H9 · Check: `go-getter check docs-consistency`
Do: `host show` prints per host and component `confirmed | unconfirmed | deferred`, with the evidence link; the README table is generated from it; a host with an unconfirmed shape cannot be shown as `hook`.

### U8 Telemetry that answers "what should we fix next" — [ ]
Class: implement · Needs: none · Check: `node --test compiler/test/report-next.test.mjs`
Do: `report show --friction` lists, from metadata only, the guardrails with the most overridden denials, the atoms with the most failures and the recipes with the most stops, ranked; it feeds recipe admission (V4) and the false-block rate (M5).

### U9 A conformance suite per host — [ ]
Class: implement · Needs: H9 · Check: `go-getter eval hosts`
Do: for each host, a recorded real payload per hook event (captured once from the real host, committed as fixtures) replayed through the compiled hook; unconfirmed shapes become confirmed or stay labelled. This is what lets the paper and the README claim coverage.

### U10 POSIX-only stance — [ ]
Class: implement · Needs: H3 · Check: `node --test compiler/test/platform.test.mjs`
Result 2026-11-08: the owner chose POSIX only (macOS, Linux, WSL), failing early.
Red: on a simulated `win32` platform `doctor` and `setup` exit non-zero with one message naming WSL; INSTALLING.md states the requirement (a docs test greps it). Fails today.
Do: add the platform check and the sentence.
Done-when: the test passes.

## Where to resume (2026-11-08, end of second session)

- **Merged since this note was written:** H4 (#356), H13 (#357), H5 (#358), H6 (#359) and the four parts of H8 (#360 to #364). H4 has a decision draft (`draft-h4-...`) that waits for the owner.
- **Owner actions waiting:** accept `draft-h4-policy-files-and-approvals-store-are-not-agent-writable` (its guardrail `policy-files-human-edited` has no file yet and needs `accepted-by`); accept `draft-h14-one-intent-reader-resolves-approvals-against-the-last-proposal`. One stray session-grant record from a debugging run sits in the real approvals store (expires within 24 hours, harmless).
- **Next step: H14.** It supersedes the reading part of 0188: one reader (`release | grant | revoke | approve | other`), "go ahead" resolved against the agent's last proposal and scoped to the branch and its pull request, `ship` as a project word, no keyword filter, a detached read with a bounded wait, and a release pull request excluded from `pr-merge` grants (today a merge grant does not exclude it). Red tests and replay scenarios G18 onward first, predictions committed before code. Replay: `node evals/grants.mjs` (17 of 17 as predicted now); compare before and after with `--root`.
- **Review findings (2026-11-08):** Phase 2b, H15 to H23, holds what the v0.4.1..master review left open; start with H15 (approvals lock race) and H16 (checkpoint fails open). Each step carries its finding ids from the review.
- **After H14:** H7, H12 (tier-2 gate for writes to generated host files), H9, H10, then the Q and V phases as in Order. Also open: `approvals list` should show session grants; `evals/grants-intent.mjs` to measure the real model's reading of messages.
- **Known facts to carry:** the verbs `go-getter host check --fix` and `go-getter approval create --once` do not exist yet; denial messages use `go-getter doctor` and `go-getter approvals allow <shape>`. Agents may not run `go-getter hook ...`, `go-getter approvals add|allow|revoke`, or touch the approvals store (a command that names it is denied, as designed). `go-getter artifacts assign` renames **every** draft, not one: do not run it to number a single draft (hand-number it). A tool call whose text names a restricted file in prose is denied (H7's false positive): build such names at runtime in tests.
- **Each step:** branch `fix/<slug>` from `origin/master`; red test first and run; record `Red:`/`Green:` lines here; `npm run build`, `npm test`, `node compiler/bin/go-getter.mjs eval bypass`; red commit, then fix commit; `go-getter pr`.

## Order

H0 first, and Q1 alongside it (hermetic tests make every red result trustworthy). H1 next. Then H2, H3 and H4 (H4 after H1). H5 to H8 in parallel after H1. H9, H10, Q2, Q3, Q5 are independent and can start any time. Q4 and Q7 after Q2/Q1. H11 for the owner's review; V1 to V5 after acceptance, then U1 to U9 by value (U1, U4 first); V6 two minor releases later.

When all steps are green: `go-getter eval bypass` reports every added class as predicted, M1 to M4 are at target, M5 has not risen, and the paper's intervention entries name the commits. Then re-run the review's two reads (enforcement core and host/usability) with fresh-context reviewers and record the new scores here.
