// S13 of docs/plans/single-run-flow.md: the `run-plan` skill and its `delegation.md` carry every rule of the design's synthesis table, name no host
// or host tool, and `autonomous-run` is a pointer to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_TERMS } from '../src/checks/neutral.mjs';
import { agentOutputs, BRIEF_HEAD, BRIEF_PLAN } from '../src/agents.mjs';
import { stepDelegation } from '../src/runs/wave.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = path.join(root, 'src/skills/run-plan');
// The delegation rules are shared by `run-plan` and `roadmap`, so they live with the other shared files.
const shared = path.join(root, 'src/shared');
const read = (f) => readFileSync(path.join(f === 'delegation.md' ? shared : dir, f), 'utf8');
const HOST_TOOLS = /\b(AskUserQuestion|ask_user|request_user_input|TodoWrite|TaskStop|Agent tool|subagent_type)\b/;

test('run-plan and delegation.md exist, with the skill front matter', () => {
  assert.ok(existsSync(path.join(dir, 'SKILL.md')) && existsSync(path.join(shared, 'delegation.md')));
  assert.ok(!existsSync(path.join(dir, 'delegation.md')), 'one copy of the rules');
  const head = read('SKILL.md').split('---')[1];
  assert.match(head, /^\s*name: run-plan\s*$/m);
  assert.match(head, /description: .*plan/);
});

test('they name no host and no host tool', () => {
  for (const f of ['SKILL.md', 'delegation.md']) {
    const text = read(f);
    for (const re of HOST_TERMS) assert.doesNotMatch(text, re, `${f} names a host (${re})`);
    assert.doesNotMatch(text, HOST_TOOLS, `${f} names a host tool`);
  }
  assert.match(read('SKILL.md'), /question tool/i);
});

// One row per rule of the design's synthesis table (docs/plans/assets/single-run-flow-design.md); each is a phrase the skill must carry.
const RULES = {
  'one entry point': /go-getter plan run/,
  'start sheet and approval binding': /start sheet/i,
  'caps and grants come from the sheet': /caps?\b.*grants?|grants?\b.*caps?/is,
  'the run record, stop codes, attempt counter': /go-getter plan attempt/,
  'the five stop classes': /owner[\s\S]*time[\s\S]*blocked[\s\S]*external[\s\S]*continue/,
  'prep before the pull request, in order': /go-getter:capture[\s\S]*go-getter:conform[\s\S]*go-getter:lint[\s\S]*go-getter:attribute/,
  'State is the only resume point': /go-getter plan state/,
  'branch: argument, then the plan header, then a new branch': /argument[\s\S]*`branch:`[\s\S]*new branch/i,
  'an ambiguous branch is a blocking item': /blocking/,
  'the context stop counts the parent\'s own calls': /own tool calls/i,
  'the owner queue is asked once at a stop': /once at a stop|asked once/i,
  'never ask mid-run': /never ask (a question )?mid-run|do not ask mid-run/i,
  'push after every step': /push after every step|push after each step/i,
  'delegation lives in the shared delegation.md': /\.\.\/\.\.\/shared\/delegation\.md/,
  'a 20-line report with a verdict': /20 lines/,
  'the meter line': /asks:.*interruptions:.*queued:.*steps:.*proven:/s,
  'the project answers': /slot-tool[\s\S]*landing[\s\S]*ci-log[\s\S]*finish-checks[\s\S]*disk-floor-mb/,
  'delivery and an empty run': /delivery[\s\S]*empty-run|empty-run[\s\S]*delivery/,
  'a denied shape is queued and its step skipped': /not on the start sheet|queued and (its|the) step is skipped/i,
  'any actor may end a run': /go-getter plan stop/,
  // Step 9 of run-plan-efficiency: `plan wave` computes the waves and inline or delegate, so the skill names it instead of `plan next --json`.
  'the wave is planned before anything is spawned': /Before spawning[\s\S]*go-getter plan wave[\s\S]*`inline`[\s\S]*`delegate`/i,
  'push, CI, dispatch and merge stay with the parent': /push, CI watches, dispatch and merge are always yours/i,
  'long-lead items first, a text before each question': /long-lead[\s\S]*at the start[\s\S]*text first/i,
  'a wave runs in one turn and the Run: line routes it': /whole wave in one turn[\s\S]*`Run:` line/i,
  'a brief is a shared head and a tail, paths only': /head[\s\S]*tail[\s\S]*paths, never pasted content/i,
  'warm then spawn for three or more': /three or more[\s\S]*warmer/i,
  'no poll loop and no pgrep on its own text': /no poll loop[\s\S]*pgrep -f/i,
  'a blocked handoff is respawned at most twice': /BLOCKED handoff[\s\S]*at most 2/,
  'a fresh reviewer for any change outside docs, verdict in the PR body': /fresh read-only reviewer[\s\S]*withholding[\s\S]*pull request body/i,
  'a landing that must not merge opens the pull request with pr': /`pr-only`[^\n]*`go-getter pr`/,
  'a plan that leaves the merge to a person is never shipped': /leaves the merge to a person[^\n]*`go-getter pr`[^\n]*never[^\n]*`ship`/i,
  'a branch with a Data step is shipped without the model gates': /`Data:` step[^\n]*`--no-conform --no-review`/,
  'a change is reviewed before its pull request opens': /review step is not done when its pull request opens/i,
  'under per-run the owner merge does not hold the pull request': /`per-run`[^\n]*`go-getter plan stop`, then `go-getter pr`/,
  'prep on a Data branch follows the Data rule': /prep[\s\S]*`Data:` step[^\n]*Data steps/,
  'the project ledger line': /ledger line/i,
  'delegate to the role the Run: line names, without a model': /`Executor:`[\s\S]*without naming a model/i,
  'nothing left running after cleanup': /no process or open port/i,
};
test('the skill carries each rule of the synthesis table', () => {
  const text = read('SKILL.md');
  for (const [name, re] of Object.entries(RULES)) assert.match(text, re, `run-plan lacks: ${name}`);
});

const DELEGATION = {
  'inline or delegate': /inline/i,
  'a cap on concurrent agents read from the project answer': /max-concurrent/,
  'a brief with a budget of 40 and 60 tool calls': /40[\s\S]*60/,
  'a handoff of at most 12 lines': /12 lines/,
  'at most 2 respawns': /2 respawns|two respawns/i,
  'a cold read-only reviewer': /read-only/i,
  'one warmer, then the rest': /warm/i,
  'a worker never pushes or waits on CI': /never push/i,
  'cleanup of what the run created': /cleanup/i,
  '3 agents by default, the project answer overrides': /3 by default[\s\S]*max-concurrent/,
  'cache lifetime chosen per brief': /1 hour[\s\S]*over 5 minutes[\s\S]*5 minutes/,
  'the warmed prefix is byte-identical': /prefix is byte-identical/,
  'compact between clusters, not inside one': /between clusters, not inside one/,
  'ping rule': /lifetime minus two minutes[\s\S]*never for workers/i,
  'escalation is bounded by the router and ends at a human': /escalate only up to the router's maximum, then queue it/i,
  'an escalation keeps the data class': /--escalate [^`]*\[--data-class <class>\]/,
  'a router that answers human means nothing is spawned': /`action: human`, spawn nothing[^\n]*owner/i,
  'a Data step is inline only on an eligible model': /`Data:` step inline only[^\n]*`options`/,
  'without cost-routing a delegation still happens': /not adopted[^\n]*without a model[^\n]*`Data:`[^\n]*queue/i,
  'the review of a Data step is routed with its class': /--class review --data-class <class> --host <host>/,
  'the verdict is passed to pr or ship, not edited in': /`--why`[^\n]*`gh pr edit`/,
  'the model gates are skipped for Data': /`--no-conform --no-review`[^\n]*review[^\n]*stands in/i,
  'one rule covers every path by which a model sees Data content': /## Data steps[\s\S]*No model reads[^\n]*unless[^\n]*`options`/,
  'the parent does not read an ineligible diff': /`go-getter:conform`[^\n]*`go-getter:attribute`[^\n]*`options`/,
  'a missing delegateModel counts as no model': /null `delegateModel`/,
  'a large diff is reviewed in slices': /disjoint slices[\s\S]*cross-slice/,
  'a step with Data is routed with its data class, not by the hook': /`Data:`[^\n]*always[^\n]*--data-class/i,
};
test('delegation.md carries the delegation rules', () => {
  const text = read('delegation.md');
  for (const [name, re] of Object.entries(DELEGATION)) assert.match(text, re, `delegation.md lacks: ${name}`);
});

// A parent followed only part of a brief listed in sentences, so the brief was a template to fill in. Since step 9 of
// run-plan-efficiency `plan brief` prints the head (Read, Budget, Stop-if, Return) and the step's tail, so the file keeps a template of
// the tail only, for the lines the parent adds and for work that is no plan step; the handoff fields are named in Handoff.
test('delegation.md names `plan brief` and gives the tail as a fill-in template', () => {
  const brief = read('delegation.md').match(/## Brief\n[\s\S]*?(?=\n## )/)?.[0] ?? '';
  assert.match(brief, /go-getter plan brief/);
  const template = brief.match(/```\n([\s\S]*?)```/)?.[1];
  assert.ok(template, 'the Brief section holds a fenced template');
  for (const label of ['Goal', 'Done-when', 'Own', 'Slot', 'Known', 'Checks', 'Limits']) {
    assert.match(template, new RegExp(`^${label}: `, 'm'), `the template lacks ${label}`);
  }
  for (const label of ['Read', 'Budget', 'Stop-if', 'Return']) assert.doesNotMatch(template, new RegExp(`^${label}: `, 'm'), `${label} is the command's`);
  const handoff = read('delegation.md').match(/## Handoff\n[\s\S]*?(?=\n## )/)[0];
  for (const field of ['result', 'proven', 'failing', 'ruled out', 'files', 'commits', 'calls', 'leftovers', 'hand-resolved', 'question', 'detail', 'next']) {
    assert.ok(handoff.includes(field), `Handoff lacks ${field}`);
  }
});

// Step 9 of docs/plans/run-plan-efficiency.md (akasha): the skill uses the commands instead of prose procedures, and gets shorter.
test('the skill names each command that replaced a prose procedure', () => {
  const skill = read('SKILL.md');
  for (const name of ['plan finish-step', 'plan brief', 'plan wave', 'plan review-packet', 'handoff-check', 'context-tokens']) {
    assert.ok(skill.includes(name), `run-plan does not name ${name}`);
  }
  assert.match(skill, /review-packet[^\n]*--out/, 'the packet goes to a scratch directory');
  assert.match(skill, /second round[^\n]*important[^\n]*`--since <sha> --findings <file>`/i);
  assert.match(skill, /never spawns a writing agent/);
  assert.match(skill, /read-only explorers/);
  assert.match(skill, /full suite[^\n]*once/i);
  assert.match(skill, /send (it |them )?the tail only/i);
  const rules = read('delegation.md');
  for (const name of ['plan brief', 'plan wave', 'plan review-packet', 'handoff-check', 'context-tokens']) assert.ok(rules.includes(name), `delegation.md does not name ${name}`);
  assert.match(rules, /never spawn a writing agent/);
});

test('both files are smaller than they were before the commands existed', () => {
  // Sizes in bytes at go-getter d36d5ee, the commit the plan was written against.
  const BEFORE = { 'SKILL.md': 12903, 'delegation.md': 13731 };
  for (const [f, was] of Object.entries(BEFORE)) {
    const now = statSync(path.join(f === 'delegation.md' ? shared : dir, f)).size;
    assert.ok(now < was, `${f} is ${now} bytes, it was ${was}`);
  }
});

test('the writing agents are generated with the head `plan brief` prints, so a brief to them is the tail only', () => {
  const step = { id: '3', title: 't', fields: { Do: 'x' }, check: 'true' };
  const rel = 'docs/plans/some-plan.md';
  const printed = stepDelegation(step, rel).head;
  assert.ok(printed.includes(rel));
  assert.equal(BRIEF_HEAD, printed.replace(rel, BRIEF_PLAN), 'one source: the same bytes but for the plan path');
  const out = agentOutputs(root, ['claude-code']);
  const of = (role) => out[`.claude/agents/${role}.md`].content;
  assert.ok(of('implementer').includes(BRIEF_HEAD), 'the implementer definition holds the head');
  assert.ok(of('tester').includes(BRIEF_HEAD), 'so does the other role that writes');
  assert.ok(!of('reviewer').includes('Budget:'), 'a reviewer gets the Review section, not a brief');
});

test('autonomous-run is a one-line pointer that resolves', () => {
  const text = readFileSync(path.join(root, 'src/skills/autonomous-run/SKILL.md'), 'utf8');
  const body = text.split('---').slice(2).join('---').trim();
  assert.ok(body.split('\n').filter(Boolean).length <= 2, 'one line of body');
  assert.match(body, /run-plan/);
  assert.ok(existsSync(path.join(root, 'src/skills/run-plan/SKILL.md')));
});

test('working-a-change points to run-plan for a run', () => {
  const doc = readFileSync(path.join(root, 'docs/skills/working-a-change.md'), 'utf8');
  assert.match(doc, /run-plan/);
});

// TB-G2 of docs/plans/termenbox-adopts-go-getter-flow.md: a run closes over the session, not only the run.
test('Finish releases every slot of `pool status --mine`, and the report has a slots line', () => {
  const skill = read('SKILL.md');
  assert.match(skill, /go-getter pool status --mine/);
  assert.match(skill, /release each listed slot under its lease name/);
  assert.match(skill, /^- `slots:` /m);
});

test('a slot taken after the report belongs to the session and is closed before "done"', () => {
  assert.match(read('SKILL.md'), /A slot taken after the report belongs to the session: close it with the same check before the session answers "done"/);
  assert.match(read('delegation.md'), /a slot taken after the report still belongs to the session and is closed by the same check before it answers "done"/);
});

// Review round 1 of run-plan-efficiency steps 4 and 9.
test('the Handoff list has one field per line, as the checker reads it', () => {
  const handoff = read('delegation.md').match(/## Handoff\n[\s\S]*?(?=\n## )/)[0];
  for (const field of ['result', 'proven', 'failing', 'files', 'commits', 'calls', 'leftovers', 'detail', 'next']) assert.match(handoff, new RegExp(`^- ${field}: `, 'm'), field);
  assert.match(handoff, /one field per line/i);
});

test('the Parent section states where the handoff hook checks and the fallback of reading the handoff', () => {
  const parent = read('delegation.md').match(/## Parent\n[\s\S]*?(?=\n## )/)[0];
  assert.match(parent, /checkout that opened the run/);
  // No piped form is offered to an agent: the pre-tool hook exempts only `hook handoff-check --agent <id>`.
  assert.match(parent, /another checkout or slot[\s\S]*read the handoff itself/);
  assert.doesNotMatch(parent, /--stdin/);
  assert.match(parent, /writing role|role that writes/);
});

test('a heavy task without Limits makes a brief incomplete', () => {
  assert.match(read('delegation.md'), /brief with a heavy task and no Limits is incomplete/);
});

test('a held step is never spawned and `plan run` stays the authority for stops', () => {
  for (const f of ['SKILL.md', 'delegation.md']) assert.match(read(f), /`held`[^.]*never spawned[\s\S]*`(go-getter )?plan run`[^.]*(stops|next)/, f);
});

test('a writing agent has one return format and holds its rules, so it reads neither delegation.md nor the plan', () => {
  const out = agentOutputs(root, ['claude-code']);
  const of = (role) => out[`.claude/agents/${role}.md`].content;
  for (const role of ['implementer', 'tester']) {
    assert.doesNotMatch(of(role), /Reply with the result, then the evidence/, `${role}: the head's Return line is the one format`);
    assert.match(of(role), /^Read: [^\n]*Not delegation\.md[^\n]*and not the plan/m, `${role}: no read of delegation.md or of the plan`);
    assert.doesNotMatch(of(role), /shared\/delegation\.md/, `${role}: no path to a file it does not read`);
    assert.match(of(role), /^Shell: [^\n]*refused with no reason given is not a stop/m, `${role}: a plain refusal is not a stop`);
    assert.match(of(role), /^Stop-if: [^\n]*a denial that names a guardrail or hook, a second refusal/m, `${role}: what stops it`);
    for (const field of ['result', 'proven', 'next']) assert.match(of(role), new RegExp(`^Return: [^\\n]*\\b${field}\\b`, 'm'), `${role}: the handoff field ${field}, which the stop hook requires`);
    assert.match(of(role), /Escalation: /, role);
  }
  assert.match(of('explorer'), /Handoff: .*evidence/, 'a role without the head keeps the roster format');
});
