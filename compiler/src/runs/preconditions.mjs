// Preconditions of an outward command shape, checked at each use (decision 0130 item 3). They answer from the hosting
// provider's CLI (GitHub's `gh`), read-only. A check that cannot be answered (offline, no pull request) fails closed: the
// command falls back to asking a person.
//   pr-merge: the pull request is open, its base is the default branch, every check passes, and, in a run, the pull request
//             names (Refs: #N) the issue of a step in the run's range.
import { spawnSync, execFileSync } from 'node:child_process';
import path from 'node:path';
import { readPlan } from '../plan.mjs';
import { parseSimpleCommand } from '../invocation.mjs';
import { commandWords, unwrapWords } from '../shell.mjs';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { claimsFrom } from '../work/scope-gate.mjs';
import { scopesOverlap } from '../work/scope.mjs';
import { routingInputs, chooseRoute } from '../routing/policy.mjs';
import { activeRun } from './record.mjs';
import { addItem } from './queue.mjs';
import { repoNames } from './finish.mjs';

const defaultGh = (project) => (args) => {
  const r = spawnSync('gh', args, { cwd: project, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};

// The pull request a `gh pr merge ...` command names: a number, a URL or a branch, else the current branch's (null).
export function mergeTarget(command) {
  const parsed = parseSimpleCommand(String(command).trim());
  const words = parsed.simple ? parsed.words : String(command).trim().split(/\s+/);
  const at = words.findIndex((w, i) => w === 'merge' && words[i - 1] === 'pr');
  if (at < 0) return undefined;
  const flagsWithValue = new Set(['-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit', '-R', '--repo']);
  for (let i = at + 1; i < words.length; i++) {
    if (flagsWithValue.has(words[i])) i++;
    else if (!words[i].startsWith('-')) return words[i];
  }
  return null;
}

const json = (r) => {
  try {
    return r.ok ? JSON.parse(r.out) : null;
  } catch {
    return null;
  }
};

function rangeIssues(project, run) {
  const plan = readPlan(path.resolve(project, run.plan));
  return new Set(plan.steps.filter((s) => run.steps.includes(s.id) && s.issueRef?.tracker === 'github').map((s) => String(s.issueRef.key)));
}

// { ok: true } or { ok: false, reason }. `run` is the active run when it is what grants the use, else null.
// A push that publishes a tag is not the branch push a grant covers: tags start releases (decisions 0094, 0187). Names `--tags`,
// `--follow-tags`, a `refs/tags/` refspec, a version-shaped refspec (`v1.2.3`), or a refspec naming a tag that exists in the repository.
function tagPush(project, command) {
  for (const words of commandWords(String(command)) ?? []) {
    const eff = unwrapWords(words);
    const at = eff.findIndex((w, i) => path.basename(eff[0]) === 'git' && w === 'push' && i > 0);
    if (at < 0) continue;
    const rest = eff.slice(at + 1);
    if (rest.some((w) => /^--(?:tags|follow-tags)\b/.test(w))) return true;
    const refspecs = rest.filter((w) => !w.startsWith('-')).slice(1);
    for (const spec of refspecs) {
      const dst = spec.replace(/^\+/, '').split(':').pop();
      if (dst.startsWith('refs/tags/') || /^v?\d+\.\d+/.test(dst)) return true; // a version-shaped name is read as a tag even before it exists
      try {
        execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/tags/${dst}`], { cwd: project, stdio: 'ignore' });
        return true;
      } catch {
        // not a tag here
      }
    }
  }
  return false;
}

export function checkShape({ project, id, command, run = null, gh = defaultGh(project) }) {
  if (id === 'git-push' && tagPush(project, command)) return { ok: false, reason: 'the push names a tag, and a tag starts a release, so a person approves it' };
  if (id !== 'pr-merge') return { ok: true };
  const target = mergeTarget(command);
  const ref = target ? [target] : [];
  const pr = json(gh(['pr', 'view', ...ref, '--json', 'number,state,baseRefName,body,title,isDraft']));
  if (!pr) return { ok: false, reason: 'the pull request could not be read (offline, or none for this branch)' };
  if (pr.state !== 'OPEN' || pr.isDraft) return { ok: false, reason: `pull request #${pr.number} is not open and ready` };
  const repo = json(gh(['repo', 'view', '--json', 'defaultBranchRef']));
  const base = repo?.defaultBranchRef?.name;
  if (!base) return { ok: false, reason: 'the default branch could not be read' };
  if (pr.baseRefName !== base) return { ok: false, reason: `pull request #${pr.number} targets ${pr.baseRefName}, not the default branch ${base}` };
  const checks = json(gh(['pr', 'checks', ...ref, '--json', 'name,bucket']));
  if (!Array.isArray(checks)) return { ok: false, reason: `the checks of pull request #${pr.number} could not be read` };
  if (!checks.length) return { ok: false, reason: `pull request #${pr.number} has no checks to wait for` };
  const bad = checks.filter((c) => !['pass', 'skipping'].includes(c.bucket));
  if (bad.length) return { ok: false, reason: `checks are not green on pull request #${pr.number}: ${bad.map((c) => `${c.name} (${c.bucket})`).join(', ')}` };
  if (run) {
    const issues = rangeIssues(project, run);
    const named = [...`${pr.title}\n${pr.body ?? ''}`.matchAll(/#(\d+)/g)].map((m) => m[1]);
    if (!named.some((n) => issues.has(n))) return { ok: false, reason: `pull request #${pr.number} names no issue of a step in the run's range (${[...issues].map((n) => `#${n}`).join(', ') || 'none'})` };
  }
  return { ok: true };
}

// ---- The preflight of a run (run-plan-efficiency step 7) ----
// What would stop the run later is found when it opens and put on the owner queue with its fix: a claim left in this worktree (it would
// gate `ship`), steps with no `Scope`, a class the router sends to a person, and CI path filters that the plan's paths do not trigger.
// A missing optional input (no claims record, no routing adopted, no workflows directory) is nothing to report, never an error.

const unquote = (s) => String(s).trim().replace(/^(['"])(.*)\1$/, '$2');
const flowList = (s) => s.trim().replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
const CHANGE_EVENTS = ['push', 'pull_request', 'pull_request_target'];
// One `paths` entry: a quoted or plain scalar, else null (an alias, an anchor, a tag, a block scalar, a nested collection, nothing).
const pathItem = (s) => (/^(['"]).*\1$/.test(s) ? unquote(s) : !s || /^[*&!|>[{'"]/.test(s) ? null : s);
// The entries of a `paths` filter, or null (unfiltered) when there is none or one of them cannot be read.
const pathsOrNull = (items) => (items.length && items.every((p) => p !== null) ? items : null);

// The name of a workflow and its triggers that fire on a change: { name, triggers: [{ event, paths }] }, `paths` null when the trigger
// has no `paths` filter. The project has no YAML parser, so this is a line reader with these limits: it reads the top-level `on:` as a
// scalar, a flow list (on one line or several) or a block mapping; a `paths:` as a one-line flow list or a block list of plain or
// quoted scalars; a comment starts at a `#` after a space. It does not read anchors, aliases, multi-line scalars, a `paths` flow list
// over several lines or a flow mapping after `on:` (its events are read as unfiltered). A `paths` value it cannot read, an empty one,
// and a trigger with only `paths-ignore` or `branches` are read as unfiltered (`paths: null`): an unread filter errs towards "CI runs".
export function workflowTriggers(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '').replace(/\s+$/, '')).filter((l) => l.trim());
  const indent = (l) => l.length - l.trimStart().length;
  const name = lines.map((l) => /^name\s*:\s*(.+)$/.exec(l)).find(Boolean);
  const out = { name: name ? unquote(name[1]) : null, triggers: [] };
  const at = lines.findIndex((l) => /^(?:on|'on'|"on")\s*:/.test(l));
  if (at < 0) return out;
  const add = (event, paths = null) => CHANGE_EVENTS.includes(event) && out.triggers.push({ event, paths });
  let inline = lines[at].slice(lines[at].indexOf(':') + 1).trim();
  if (inline.startsWith('[')) for (let i = at + 1; i < lines.length && !inline.includes(']'); i++) inline += lines[i].trim();
  if (inline.startsWith('{')) for (const e of CHANGE_EVENTS) if (new RegExp(`(^|[{,\\s])${e}\\s*:`).test(inline)) add(e);
  if (inline) {
    if (!inline.startsWith('{')) flowList(inline).forEach((e) => add(e));
    return out;
  }
  const block = [];
  for (let i = at + 1; i < lines.length && indent(lines[i]) > 0; i++) block.push(lines[i]);
  if (!block.length) return out;
  const depth = indent(block[0]);
  for (let i = 0; i < block.length; i++) {
    if (indent(block[i]) !== depth) continue;
    const item = /^-\s*(.+)$/.exec(block[i].trim());
    if (item) {
      add(unquote(item[1]));
      continue;
    }
    const event = unquote(block[i].trim().replace(/\s*:.*$/, ''));
    let paths = null;
    for (let j = i + 1; j < block.length && indent(block[j]) > depth; j++) {
      const m = /^paths\s*:\s*(.*)$/.exec(block[j].trim());
      if (!m) continue;
      if (m[1]) paths = /^\[.*\]$/.test(m[1]) ? pathsOrNull(m[1].slice(1, -1).split(',').map((p) => p.trim()).filter(Boolean).map(pathItem)) : null;
      else {
        const items = [];
        for (let k = j + 1; k < block.length && indent(block[k]) >= indent(block[j]) && block[k].trim().startsWith('-'); k++) items.push(pathItem(block[k].trim().slice(1).trim()));
        paths = pathsOrNull(items);
      }
      break;
    }
    add(event, paths);
  }
  return out;
}

// The workflows of a checkout that fire on a change: [{ label, triggers }]. No directory, or an unreadable file, is no workflow.
function changeWorkflows(project) {
  const dir = path.join(project, '.github', 'workflows');
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    try {
      const w = workflowTriggers(readFileSync(path.join(dir, f), 'utf8'));
      if (w.triggers.length) out.push({ label: w.name ? `${w.name} (${f})` : f, triggers: w.triggers });
    } catch {
      // an unreadable workflow is not judged
    }
  }
  return out;
}

// The router's full answer for a class, as `go-getter route --class` gives it with no host named; null when routing is not adopted.
function projectRoute(project) {
  try {
    const inputs = routingInputs(project, undefined);
    if (!inputs) return null;
    const ttl = inputs.policy.cacheTtl?.subagent ?? '5m';
    return (taskClass) => chooseRoute({ ...inputs, taskClass, capabilities: [], step: { sessionTokens: 0, cache: 'warm' }, ttl });
  } catch {
    return null;
  }
}

// A list as a question shows it: the queue cuts a question at 400 characters, so a long list is capped and never pushes the fix out.
const capped = (list, max) => (list.length > max ? `${list.slice(0, max).join(', ')} and ${list.length - max} more` : list.join(', '));
const many = (ids, max = Infinity) => `step${ids.length > 1 ? 's' : ''} ${capped(ids, max)}`;
const findingId = (kind, key) => `pf-${kind}-${createHash('sha256').update(String(key)).digest('hex').slice(0, 8)}`;

// The findings of the plan `file` (absolute) for the steps `ids` of the run (default: every step not yet done), each with the queue
// item that carries its fix: [{ kind, summary, item, ... }]. `route(class)` answers { action, reason } (default: the project's router).
export function preflightFindings(project, file, { ids = null, route = projectRoute(project) } = {}) {
  const plan = readPlan(file);
  const rel = path.relative(project, file).split(path.sep).join('/');
  const pending = plan.steps.filter((s) => (ids ? ids.includes(s.id) : ['pending', 'in progress', 'blocked'].includes(s.state)));
  const findings = [];

  // 1. Claims made from this worktree that are not a unit of this run.
  const own = new Set([...pending.flatMap((s) => [s.unit, s.planUnit]), plan.feature?.unit].filter(Boolean));
  let claims = [];
  try {
    claims = claimsFrom(project).filter((c) => !own.has(c.unit));
  } catch {
    // no readable claims record
  }
  for (const c of claims) {
    if (c.expired) findings.push({ kind: 'claim-expired', unit: c.unit, summary: `${c.unit}: an expired claim from this worktree (fyi)`, item: { class: 'fyi', question: `The claim on ${c.unit} made from this worktree has expired; it holds no scope. Fix, if it is unwanted: go-getter work release ${c.unit}` } });
    else findings.push({ kind: 'claim-live', unit: c.unit, summary: `${c.unit} is claimed from this worktree and is not a unit of this run (blocking); fix: go-getter work release ${c.unit}`, item: { class: 'blocking', question: `Unit ${c.unit} is still claimed from this worktree and is not a unit of this run; its scope would gate ship later. Fix: go-getter work release ${c.unit}` } });
  }

  // 2. Steps with no Scope field (`Scope: none` is a declared, empty scope).
  const bare = pending.filter((s) => s.scope === undefined).map((s) => s.id);
  if (bare.length) {
    const go = 'go on without a Scope';
    findings.push({ kind: 'no-scope', steps: bare, summary: `${many(bare)} of ${rel} ${bare.length > 1 ? 'have' : 'has'} no Scope (default: go on); fix: add a Scope line`, item: { class: 'default', question: `${many(bare, 12)} of ${rel} ${bare.length > 1 ? 'have' : 'has'} no Scope field, so the scope gate and wave planning cannot cover ${bare.length > 1 ? 'them' : 'it'}. Fix: add a Scope line to each.`, options: [go, 'add a Scope line to each step first'], recommendation: go, proceeds: 'the steps run without scope coverage' } });
  }

  // 3. A class the router sends to a person.
  if (route) {
    for (const cls of [...new Set(pending.map((s) => s.class))]) {
      let answer = null;
      try {
        answer = route(cls);
      } catch {
        // an unanswerable route is not a finding
      }
      if (answer?.action !== 'human') continue;
      const steps = pending.filter((s) => s.class === cls).map((s) => s.id);
      findings.push({ kind: 'human-route', class: cls, steps, summary: `routing sends class "${cls}" (${many(steps)}) to a person (blocking)`, item: { class: 'blocking', question: `Routing sends class "${cls}" to a person${answer.reason ? ` (${answer.reason})` : ''}, and ${many(steps, 12)} of ${rel} use${steps.length > 1 ? '' : 's'} it. Fix: give the class a start tier in routing-start-tiers, or change the Class of the steps.` } });
    }
  }

  // 4. CI that the plan's paths would not trigger: every workflow that fires on a change has a path filter, and none matches a Scope path.
  // Meant so: one workflow that would run (an unfiltered trigger, or a filter that matches) clears the finding, since some CI then runs
  // for the change; a filtered workflow beside it that stays quiet is not reported.
  let names = new Set();
  try {
    names = repoNames(project);
  } catch {
    // not a checkout: every step with a Repo is another repository's
  }
  const here = (s) => {
    const repo = s.fields?.Repo?.trim();
    return !repo || names.has(repo) || names.has(repo.split('/').pop());
  };
  const scope = pending.filter(here).flatMap((s) => s.scope ?? []);
  const workflows = changeWorkflows(project);
  if (scope.length && workflows.length && workflows.every((w) => w.triggers.every((t) => t.paths))) {
    const hit = workflows.some((w) => w.triggers.some((t) => scopesOverlap(scope, t.paths.filter((p) => !p.startsWith('!')))));
    if (!hit) {
      const labels = workflows.map((w) => w.label);
      const away = pending.filter((s) => !here(s)).map((s) => `step ${s.id} (Repo: ${s.fields.Repo.trim()})`);
      const go = 'go on and run the checks locally before the merge';
      findings.push({ kind: 'ci-miss', workflows: labels, summary: `no CI workflow would run for the plan's paths: ${labels.join(', ')} (default: go on)`, item: { class: 'default', question: `No CI would run for this plan. Fix: add the paths to a workflow's filter. The path filters of ${capped(labels, 3)} match no Scope path of its pending steps.${away.length ? ` ${capped(away, 3)}: not checked.` : ''}`, options: [go, 'widen a workflow path filter first'], recommendation: go, proceeds: 'the steps run; their checks run locally' } });
    }
  }
  return findings.map((f) => ({ ...f, item: { ...f.item, id: findingId(f.kind, f.unit ?? f.class ?? (f.steps ?? f.workflows).join(',')) } }));
}

// Runs the preflight for the active run and queues each finding once (the queue deduplicates by id). Returns { findings, lines }:
// `lines` has one summary line per finding kind that queued something new, so a clean plan and a repeated call print nothing.
export function runPreflight(project, file, { route, env = process.env } = {}) {
  const run = activeRun(project, { env });
  if (!run) return { findings: [], lines: [] };
  const findings = preflightFindings(project, file, { ids: run.steps, ...(route ? { route } : {}) });
  const fresh = new Map();
  for (const f of findings) {
    if (!addItem(project, f.item, { env })?.added) continue;
    fresh.set(f.kind, [...(fresh.get(f.kind) ?? []), f.summary]);
  }
  return { findings, lines: [...fresh.values()].map((s) => `preflight: ${s.join('; ')}; see go-getter plan queue list`) };
}
