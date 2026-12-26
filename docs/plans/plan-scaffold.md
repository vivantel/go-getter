# Design: a command writes the plan's skeleton

Status: proposed, for the owner's sign-off. Nothing here is built. It is step 6 of akasha's `docs/plans/run-drive.md`.

## Problem

In the driven-run trial the session that writes the plan costs more time and tokens than the run that follows it (0.91 M tokens, 0.50 USD and 100 s against 0.71 M, 1.04 USD and 235 s, in the last version tried).

Counts from the three plan-writing sessions of that version (runs 28 to 30), means per session:

| | |
| --- | --- |
| Model requests | 15.7 |
| First request's context | 25 k tokens |
| Cache reads | 827 k tokens |
| Cache writes | 74 k tokens |
| Output | 12.3 k tokens |
| Tool calls on skill files | 7.3 |
| Tool calls on `go-getter` commands | 10.3 |
| Tool calls reading the project | 5.3 |
| Other commands | 4.3 |
| Tool calls writing files | 3.7 |

So the tokens are the number of requests times a growing context. Output is small. The saving has to come from fewer requests and less loaded text, not from a shorter plan.

## What exists

`go-getter plan draft "<goal>" --planner "<command>"` (`compiler/src/plan-draft.mjs`) already takes steps as JSON, renders them, parses the result and leaves the plan unapproved. It does not write `Owner:`, `Scope:`, `Run:`, the review step or State, it names the file from the goal, and it starts from a goal, not an approved outcome brief.

## Proposal

Extend that renderer. The session makes two calls:

1. `go-getter plan scaffold <outcome>` prints what the model needs to judge, in one reply: the outcome brief, the roster, the answers that shape a plan (delivery, landing, agent cap), the paths of the rules that can apply, and the input shape below. It replaces reading the `roadmap` skill and exploring for settings.
2. `go-getter plan scaffold <outcome> --write -` reads the judgments as JSON and writes the plan, or lists what is wrong.

The model supplies, per step: title, Do, Done-when, Check, paths it writes, needs, class, effort. For the plan: title, Accept, and owner questions with a recommendation each.

The command derives: ids, `Owner:`, `Scope:`, `Run:` (wave, cluster, executor from the roster), `‖` markers, one review step per wave that changes code, the run-order block and critical path, the Owner queue block, and State. It refuses what it can check: unknown needs, cycles, two steps of one wave with overlapping paths, a wave over the cap, a missing Check.

It does not: judge the split, write knowledge artifacts, or approve. A step that needs a decision record is written by the model as today.

## Choices for the owner

1. **Where the judgments come from.** Recommended: the session itself, as above. Alternative: a headless planner behind `--planner`; no parent session at all, but the planner cannot ask the owner anything.
2. **The `roadmap` skill.** Recommended: it keeps the interview and the artifacts and points at the command for the plan file, losing the format rules the command now holds. Alternative: a separate short skill for small outcomes; two places to keep in step.
3. **`plan draft`.** Recommended: keep it and share the renderer. Alternative: replace it; fewer commands, but a change for anyone who calls it.

## Done when

The same trial fixture's plan-writing session, three runs, against the means above: at most 6 model requests and under 0.35 M tokens (an estimate, not measured), the plan passes `go-getter plan status`, and the driven run of it passes the probe. The three runs are paid and need the owner's word.

## Not known

The trial's outcome is small and splits one obvious way. Whether the skeleton holds for an outcome with shared files, a human step or several repositories is untested, and so is the quality of a plan written without reading the skill.
