// go-getter plan status|next [plan] [--json] [--from-default] | start <id> [plan] [--worktree <slug>] | done <id> [plan] |
// finish-step <id> [plan] [--repo-dir <path>] [--no-push] [--beside <paths>] | brief <step> [plan] [--json] | wave [plan] [--json] |
// review-packet <step>[,<step>...] [plan] [--base <ref>] [--since <sha> --findings <file>] [--repo-dir <path>] [--out <dir>] [--json] |
// issue create|comment|close <id> [plan] [--dry-run] [--text <t> | --stdin] [--reason completed|not-planned]:
// read a Markdown plan's steps, move one through its markers (decision 0069, plan A.2) and write to the step's GitHub issue (0117).
import path from 'node:path';
import { format } from 'node:util';
import { readPlan, resolvePlan, unapprovedReason, stemOf, activePlanFiles, planStatus, nextSteps, nextStops, unitStates, formatStatus, formatNext, startStep, doneStep, repoRoot, formatBrief } from '../plan.mjs';
import { trackerSource } from '../trackers/index.mjs';
import { planIssue, relPlan, VERBS } from '../trackers/write.mjs';
import { callSource } from '../trackers/worksource.mjs';
import { planStaleness, planFromDefault, staleWarning } from '../plan-stale.mjs';
import { cleanGitEnv } from '../git-env.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { activeRun, isRunPlan, leftBehind, noteBranch, branchOf } from '../runs/record.mjs';
import { openRun, advanceRun, printAdvance, describeRun } from '../runs/open.mjs';
import { approvalStatus } from '../plan-approval.mjs';
import { classOf } from '../runs/stop-classes.mjs';
import { addItem, answerAndApply, listItems, formatItem, QUEUE_CLASSES } from '../runs/queue.mjs';
import { renderState, applyState } from '../runs/state.mjs';
import { emptyRun } from '../runs/delivery.mjs';
import { runParams } from '../runs/params.mjs';
import { formatSheet } from '../runs/sheet.mjs';
import { writeFileSync } from 'node:fs';
import { lastRun } from '../runs/record.mjs';
import { draftPlan, approvePlan, defaultPlanner, defaultReviewer, commandRunner } from '../plan-draft.mjs';

const USAGE = `usage: go-getter plan status|next [plan] [--json] [--from-default] | start <id> [plan] [--worktree <slug>] | done <id> [plan] | finish-step <id> [plan] [--repo-dir <path>] [--no-push] [--beside <paths>] | brief <step> [plan] [--json] | wave [plan] [--json] | review-packet <step>[,<step>...] [plan] [--base <ref>] [--since <sha> --findings <file>] [--repo-dir <path>] [--out <dir>] [--json] | issue ${VERBS.join('|')} <id> [plan] [--dry-run] [--text <t> | --stdin] [--reason completed|not-planned] | draft "<goal>" [--planner <cmd>] [--reviewer <cmd>] [--risk <file>] | approve [plan] | approval-question [plan] | queue add|list|answer ... | state [plan] [--check] | run [plan] [--through N] [--hours H] [--grant <id>]... [--json] | start --auto [plan] [--through N] [--hours H] [--grant <id>]... | next --auto [--json] | attempt <id> [--external "<cause>"] | stop [plan] | drive [plan] [--host <id>] [--max-concurrent <n>] [--host-arg <arg>]...`;

function parseArgs(sub, rest) {
  const flags = { json: false };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--json' && ['status', 'next'].includes(sub)) flags.json = true;
    else if (rest[i] === '--from-default' && ['status', 'next'].includes(sub)) flags.fromDefault = true;
    else if (rest[i] === '--worktree' && sub === 'start' && rest[i + 1] && !rest[i + 1].startsWith('--')) flags.worktree = rest[++i];
    else if (rest[i].startsWith('--')) return null;
    else positional.push(rest[i]);
  }
  const ids = ['start', 'done'].includes(sub) ? 1 : 0;
  if (positional.length < ids || positional.length > ids + 1) return null;
  return { ...flags, id: ids ? positional[0] : undefined, plan: positional[ids] };
}

// `plan issue <verb> <id> [plan] [flags]`: { verb, id, plan, dryRun, text, stdin, reason } or null.
// `--dry-run` may come first (`plan issue --dry-run create 6`): the host's ask rules match a write as `plan issue <verb> ...`
// from the verb on, so a dry run spelled this way never prompts and no write can be spelled to escape the rule. Any other
// flag comes after the verb.
function parseIssueArgs(args) {
  const lead = args[0] === '--dry-run';
  const [verb, ...more] = lead ? args.slice(1) : args;
  const o = { verb, dryRun: lead, stdin: false };
  const positional = [];
  for (let i = 0; i < more.length; i++) {
    const value = () => (more[i + 1] !== undefined ? more[++i] : null);
    if (more[i] === '--dry-run') o.dryRun = true;
    else if (more[i] === '--stdin') o.stdin = true;
    else if (more[i] === '--text' || more[i] === '--reason') o[more[i].slice(2)] = value();
    else if (more[i].startsWith('--')) return null;
    else positional.push(more[i]);
  }
  if (!VERBS.includes(verb) || positional.length < 1 || positional.length > 2 || o.text === null || o.reason === null) return null;
  if (o.stdin && o.text !== undefined) return null;
  return { ...o, id: positional[0], plan: positional[1] };
}


async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// The status with the claims ledger's live claims laid over the markers (decision 0166 item 3).
async function withClaims(root, file, status) {
  const { claimOverlay } = await import('../work/ops.mjs');
  const { remoteOf } = await import('../work/ledger.mjs');
  return claimOverlay(root, stemOf(file), status, { remote: remoteOf(root) });
}

// `plan queue add --class <blocking|default|fyi> --question <q> [--option <o>]... [--recommend <o>] [--proceeds <t>] [--step <id>] [--id <id>]`,
// `plan queue list [--json]` and `plan queue answer <id> <choice>` (a person's act): the owner queue of the active run (plan step S6).
async function planQueue(rest) {
  const [verb, ...more] = rest;
  const project = repoRoot(process.cwd());
  try {
    if (verb === 'list' && more.every((a) => a === '--json' || !a.startsWith('--'))) {
      const items = listItems(project);
      if (items === null || !activeRun(project)) throw new Error('no run is active; the queue lives in the run record');
      console.log(more.includes('--json') ? JSON.stringify(items, null, 2) : items.length ? items.map(formatItem).join('\n') : 'the queue is empty');
      return 0;
    }
    if (verb === 'answer' && more.length === 2 && !more.some((a) => a.startsWith('--'))) {
      const item = answerAndApply(project, more[0], more[1]);
      if (!item) throw new Error(`no active run has item ${more[0]}`);
      console.log(`answered ${item.id}: ${item.answer}`);
      return 0;
    }
    if (verb === 'add') {
      const o = { options: [] };
      for (let i = 0; i < more.length; i++) {
        const v = () => (more[i + 1] !== undefined ? more[++i] : null);
        const flag = more[i];
        if (flag === '--class') o.class = v();
        else if (flag === '--question') o.question = v();
        else if (flag === '--option') o.options.push(v());
        else if (flag === '--recommend') o.recommendation = v();
        else if (flag === '--proceeds') o.proceeds = v();
        else if (flag === '--step') o.step = v();
        else if (flag === '--id') o.id = v();
        else { o.bad = true; break; }
      }
      if (o.bad || !o.class || !o.question || o.options.includes(null)) {
        console.error(USAGE);
        return 2;
      }
      if (!QUEUE_CLASSES.includes(o.class)) throw new Error(`--class is one of ${QUEUE_CLASSES.join(', ')}`);
      const r = addItem(project, o);
      if (!r) throw new Error('no run is active; the queue lives in the run record');
      console.log(r.added ? `queued ${r.item.id} [${r.item.class}]` : `already queued ${r.item.id}`);
      return 0;
    }
  } catch (e) {
    console.error(`plan queue: ${e.message.split('\n')[0]}`);
    return 1;
  }
  console.error(USAGE);
  return 2;
}

// `plan state [plan] [--check]`: writes the State section of a plan from the markers, the run record and the issue state; --check writes
// nothing and exits 1 when the section on disk is not what it would write (plan step S6).
async function planState(rest, { quiet = false, cwd = process.cwd() } = {}) {
  const check = rest.includes('--check');
  const positional = rest.filter((a) => a !== '--check');
  if (positional.length > 1 || positional.some((a) => a.startsWith('--'))) {
    console.error(USAGE);
    return 2;
  }
  try {
    const project = repoRoot(cwd);
    const file = resolvePlan(cwd, positional[0]);
    const rel = path.relative(project, file).split(path.sep).join('/');
    const source = trackerSource(file, { project, name: path.relative(cwd, file) });
    const listed = await callSource(source, 'list');
    if (!listed.ok) throw new Error(listed.error.message ?? 'the plan does not parse');
    const status = planStatus({ file: path.relative(cwd, file), steps: listed.result.steps });
    const run = activeRun(project);
    const record = run && run.plan === rel ? run : (lastRun(project)?.plan === rel ? lastRun(project) : null);
    const before = readFileSync(file, 'utf8');
    const after = applyState(before, renderState({ plan: rel, steps: status.steps, run: record }));
    if (check) {
      console.log(after === before ? 'the State section is current' : 'the State section is out of date: run go-getter plan state');
      return after === before ? 0 : 1;
    }
    if (after !== before) writeFileSync(file, after);
    if (quiet) return after === before ? 0 : 10; // for callers inside this file: 10 means the section was written
    console.log(after === before ? `${rel}: State section unchanged` : `${rel}: State section written`);
    return 0;
  } catch (e) {
    console.error(`plan state: ${e.message.split('\n')[0]}`);
    return 1;
  }
}

// `plan finish-step <id> [plan] [--repo-dir <path>] [--no-push]`: the Check in the checkout of the step's `Repo`, then the marker, a
// `Progress` line, the State section, the commit and the push of the plan, in one call and one line (runs/finish.mjs).
async function planFinishStep(rest) {
  const o = { push: true };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--no-push') o.push = false;
    else if (rest[i] === '--beside') o.beside = String(rest[++i] ?? '').split(',').filter(Boolean);
    else if (rest[i] === '--repo-dir') o.repoDir = rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : null;
    else if (rest[i].startsWith('--')) o.bad = true;
    else positional.push(rest[i]);
  }
  if (o.bad || o.repoDir === null || positional.length < 1 || positional.length > 2) {
    console.error(USAGE);
    return 2;
  }
  const cwd = process.cwd();
  const [id, plan] = positional;
  try {
    const { doneGate } = await import('../work/accept.mjs'); // loaded here: accept.mjs imports plan.mjs
    const { finishStep } = await import('../runs/finish.mjs');
    // The project is the repository of the plan file, not of the caller's directory: the Accept gate, the State and the commit are the plan's.
    const file = realpathSync(resolvePlan(cwd, plan));
    const project = repoRoot(path.dirname(file));
    const r = await finishStep({
      project, file, id, repoDir: o.repoDir, cwd, push: o.push, beside: o.beside, gate: doneGate,
      writeState: async (f, again) => {
        if ((await planState([path.relative(project, f)], { quiet: true, cwd: project })) === 1) throw new Error(`the marker and the Progress line are written but the State section is not (see above); nothing is committed. Fix that, then run it again to write State, commit and push: ${again}`);
      },
    });
    // Red or green, this plan is being worked on from here: the run keeps the branch.
    noteBranch(project, path.relative(project, file).split(path.sep).join('/'), branchOf(project));
    if (!r.ok) {
      console.error(`${id}: check failed (${r.check}); marker unchanged\n${r.output}`);
      return 1;
    }
    console.log(r.line ?? `${id}: already done`);
    return 0;
  } catch (e) {
    console.error(`plan finish-step ${id}: ${e.message.split('\n')[0]}`);
    return 1;
  }
}

// `plan brief <step> [plan] [--json]`: the delegation brief of one step, a head shared by its cluster and a tail of its own.
// `plan wave [plan] [--json]`: the waves of the steps that are not done, with the groups, their executor, routed model and mode
// (runs/wave.mjs), and under `held` the steps a run would stop on, each with the reason. Both only read, and print the plan's path from its repository root, never an absolute one.
// `plan drive [plan] [--host <id>] [--max-concurrent <n>] [--host-arg <arg>]...`: a prototype that runs the plan's loop as a script (runs/drive.mjs).
async function planDrive(rest) {
  const o = { hostArgs: [], maxConcurrent: 3, positional: [], host: null };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--host-arg' && rest[i + 1] !== undefined) o.hostArgs.push(rest[++i]);
    else if (rest[i] === '--host' && rest[i + 1] !== undefined) o.host = rest[++i];
    else if (rest[i] === '--max-concurrent' && /^[1-9]\d*$/.test(rest[i + 1] ?? '')) o.maxConcurrent = Number(rest[++i]);
    else if (rest[i].startsWith('--')) o.bad = true;
    else o.positional.push(rest[i]);
  }
  if (o.bad || o.positional.length > 1) {
    console.error(USAGE);
    return 2;
  }
  try {
    const { drive, driveReport } = await import('../runs/drive.mjs');
    const file = realpathSync(resolvePlan(process.cwd(), o.positional[0]));
    const project = repoRoot(path.dirname(file));
    // The host whose sessions do the work: the one named, else the first host this project is set up for that a script can start.
    const { headlessHosts } = await import('../hosts/registry.mjs');
    const { detect } = await import('../detect.mjs');
    const host = o.host ?? detect(project).hostAgents.find((h) => headlessHosts().includes(h)) ?? detect(project).hostAgents[0] ?? null;
    const result = await drive({ project, file, cliPath: process.argv[1], host, bin: process.env.GO_GETTER_DRIVE_BIN || null, hostArgs: o.hostArgs, maxConcurrent: o.maxConcurrent });
    console.log(driveReport(result));
    return result.ok ? 0 : 1;
  } catch (e) {
    console.error(`plan drive: ${e.message.split('\n')[0]}`);
    return 1;
  }
}

async function planBriefWave(sub, rest) {
  const json = rest.includes('--json');
  const positional = rest.filter((a) => a !== '--json');
  const [min, max] = sub === 'brief' ? [1, 2] : [0, 1];
  if (positional.some((a) => a.startsWith('--')) || positional.length < min || positional.length > max) {
    console.error(USAGE);
    return 2;
  }
  const [id, planArg] = sub === 'brief' ? positional : [null, positional[0]];
  try {
    const { stepDelegation, formatDelegation, planSchedule, formatWaves, routerOf } = await import('../runs/wave.mjs');
    const file = realpathSync(resolvePlan(process.cwd(), planArg));
    const project = repoRoot(path.dirname(file));
    const rel = path.relative(project, file).split(path.sep).join('/');
    const plan = readPlan(file);
    if (plan.problems.length) throw new Error(`the plan does not parse: ${plan.problems[0]}`);
    if (sub === 'brief') {
      const step = plan.steps.find((s) => s.id === id);
      if (!step) throw new Error(`no step ${id} in ${rel}`);
      const brief = stepDelegation(step, rel, readFileSync(file, 'utf8'));
      console.log(json ? JSON.stringify(brief, null, 2) : formatDelegation(brief));
      return 0;
    }
    // The gates of a run's next step apply (runs/next.mjs `runGate`), and the range of the run that is active on this plan.
    const active = activeRun(project);
    const { waves, held } = planSchedule(plan, { route: routerOf(project), external: unitStates(project), run: active?.plan === rel ? active : null });
    console.log(json ? JSON.stringify({ plan: rel, waves, held }, null, 2) : formatWaves(waves, held));
    return 0;
  } catch (e) {
    console.error(`plan ${sub}: ${e.message.split('\n')[0]}`);
    return 1;
  }
}

// `plan review-packet <step>[,<step>...] [plan] [--base <ref>] [--since <sha> --findings <file>] [--repo-dir <path>] [--out <dir>] [--json]`:
// the files a reviewer reads (the spec of the step(s), the diff, the guardrails and decisions that can apply), in one directory, and one
// line naming it, the review depth and the counts (runs/review-packet.mjs).
async function planReviewPacket(rest) {
  const o = { json: false };
  const positional = [];
  const VALUED = { '--base': 'base', '--since': 'since', '--findings': 'findings', '--repo-dir': 'repoDir', '--out': 'out' };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--json') o.json = true;
    else if (rest[i] in VALUED) o[VALUED[rest[i]]] = rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : null;
    else if (rest[i].startsWith('--')) return usage();
    else positional.push(rest[i]);
  }
  const ids = (positional[0] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.length || positional.length > 2 || Object.values(VALUED).some((k) => o[k] === null)) return usage();
  try {
    const { reviewPacket } = await import('../runs/review-packet.mjs');
    const file = realpathSync(resolvePlan(process.cwd(), positional[1]));
    const project = repoRoot(path.dirname(file));
    const r = reviewPacket({ project, file, ids: [...new Set(ids)], base: o.base, since: o.since, findings: o.findings, repoDir: o.repoDir, out: o.out, cwd: process.cwd() });
    console.log(o.json ? JSON.stringify(r.packet, null, 2) : r.line);
    return 0;
  } catch (e) {
    console.error(`plan review-packet: ${e.message.split('\n')[0]}`);
    return 1;
  }
  function usage() {
    console.error(USAGE);
    return 2;
  }
}

const DEPRECATED = (what) => `plan ${what}: deprecated, use go-getter plan run (plan status and plan next --json only read)`;

// `plan run [plan] [--through N] [--hours H] [--grant <id>]... [--json]` (plan step S5): the one verb that acts. With a run record it applies the
// record's caps, grants and stops; with none and an approved plan it opens a record from the project's answers and acts; with none and an
// unapproved plan it stops as `owner` (plan-unapproved) naming the approval act. The deprecated spellings call this function.
// Why a run on another plan was not replaced, as the part of the refusal that says what to do instead.
function refusalHint(run, branch, kept) {
  if (kept) return `It was left behind, but ${kept}. `;
  if (!branch && run.branches?.length) return 'HEAD is detached: switch to your own branch and run this again, and a run left behind is replaced. ';
  return '';
}

async function planRun(rest, deprecated) {
  if (deprecated) console.error(DEPRECATED(deprecated));
  const o = { grants: [] };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const value = () => (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : null);
    if (rest[i] === '--json') o.json = true;
    else if (rest[i] === '--through') o.through = value();
    else if (rest[i] === '--hours') o.hours = Number(value());
    else if (rest[i] === '--grant') o.grants.push(value());
    else if (rest[i].startsWith('--')) o.bad = true;
    else positional.push(rest[i]);
  }
  if (o.bad || positional.length > 1 || o.through === null || o.grants.includes(null) || (o.hours !== undefined && Number.isNaN(o.hours))) {
    console.error(USAGE);
    return 2;
  }
  const cwd = process.cwd();
  try {
    const project = repoRoot(cwd);
    let active = activeRun(project);
    const opening = o.through !== undefined || o.hours !== undefined || o.grants.length > 0;
    const branch = branchOf(project);
    // A reused worktree: another plan is named and the folder is on a branch the run never had. That run is replaced when the new one opens.
    const other = !!active && !!positional[0] && !isRunPlan(active, project, cwd, positional[0]);
    // The command line cannot be trusted to show what is being opened (a `cd`, xargs, another verb), so the replacement is gated
    // here on the file itself: a plan under docs/plans with a recorded approval, and no --grant.
    let stale = null;
    let kept = '';
    if (other && leftBehind(active, branch)) {
      const file = resolvePlan(cwd, positional[0]);
      const listed = realpathSync(path.dirname(file)) === realpathSync(path.join(project, 'docs', 'plans'));
      if (!listed) kept = 'only a plan under docs/plans replaces a run';
      else if (o.grants.length) kept = 'a plan run with --grant never replaces a run';
      else if (approvalStatus(file).state !== 'approved') kept = `${positional[0]} has no recorded approval; a person approves it: go-getter plan approve ${positional[0]}`;
      else stale = active;
    }
    if (stale) active = null;
    if (active) {
      if (opening) throw new Error(`a run is already active (plan ${active.plan}); --through, --hours and --grant apply only when a run opens; end it with: go-getter plan stop ${active.plan}`);
      if (other) throw new Error(`a run is active on ${active.plan}, not ${positional[0]} (started ${active.startedAt}${active.branches ? ` on ${active.branches.join(', ')}` : ''}); ${refusalHint(active, branch, kept)}if you took over this folder for new work, end it with: go-getter plan stop ${active.plan}; if another session is working here, use another worktree`);
    } else {
      const file = resolvePlan(cwd, positional[0]);
      const rel = path.relative(cwd, file);
      const blocked = unapprovedReason(file);
      if (blocked) {
        const reason = /plan approve/.test(blocked) ? blocked : `${blocked}; a person approves it once: go-getter plan approve ${rel}`;
        const stop = { code: 'plan-unapproved', class: classOf('plan-unapproved'), reason };
        if (o.json) console.log(JSON.stringify({ stop }, null, 2));
        else console.log(`stop (${stop.code}): ${reason}; hand over to the user`);
        return 1;
      }
      // Nothing left to do: report only, and (empty-run: note-pr) a State note onto a branch with an open pull request (plan step S8).
      if (!readPlan(file).steps.some((st) => ['pending', 'in progress', 'blocked'].includes(st.state))) {
        const line = await emptyRun(project, file, {
          answer: runParams(project)['empty-run'],
          writeState: async () => (await planState([path.relative(cwd, file)], { quiet: true })) === 10,
          ghRun: (args) => execFileSync('gh', args, { cwd: project, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
        });
        if (o.json) console.log(JSON.stringify({ done: true, empty: true, note: line }, null, 2));
        else console.log(line);
        return 0;
      }
      const { record, notice } = openRun(project, file, { ...o, replace: stale?.startedAt });
      if (stale) console.error(`plan run: the run on ${stale.plan} was left on ${stale.branches.join(', ')} and this worktree is on ${branch}; it is ended as replaced`);
      if (notice) console.error(`plan run: ${notice}`);
      (o.json ? console.error : console.log)(`run started: ${describeRun(record)}`);
    }
    if (active && positional[0]) noteBranch(project, active.plan, branch);
    const running = activeRun(project);
    if (running && !existsSync(path.join(project, running.plan))) throw new Error(`the active run's plan ${running.plan} is not on this branch; switch back to its branch, or end it with: go-getter plan stop ${running.plan} and name your plan`);
    const { code, result, error } = advanceRun(project);
    if (error) {
      console.error(`plan run: ${error}`);
      return 1;
    }
    printAdvance(result, { json: o.json, endHint: 'go-getter plan stop' });
    return code;
  } catch (e) {
    console.error(`plan run: ${e.message.split('\n')[0]}`);
    return 1;
  }
}

// `plan start --auto [plan] ...`, `plan next --auto [--json]`, `plan attempt <id>` and `plan stop` forward to the run command.
// Returns its exit code, or undefined when the call is not one of these.
async function autonomy(sub, rest) {
  const forward = async (args) => (await import('./run.mjs')).default({ args, quiet: true });
  if (sub === 'start' && rest.includes('--auto')) {
    console.error(DEPRECATED('start --auto'));
    const args = rest.filter((a) => a !== '--auto');
    const flagsWithValue = ['--through', '--hours', '--grant'];
    const positional = args.filter((a, i) => !a.startsWith('--') && !flagsWithValue.includes(args[i - 1]));
    if (positional.length > 1) {
      console.error(USAGE);
      return 2;
    }
    try {
      const root = repoRoot(process.cwd());
      const file = resolvePlan(process.cwd(), positional[0]);
      const rel = path.relative(root, file).split(path.sep).join('/');
      const at = positional.length ? args.findIndex((a, i) => a === positional[0] && !flagsWithValue.includes(args[i - 1])) : -1;
      return await forward(['start', rel, ...args.filter((_, i) => i !== at)]);
    } catch (e) {
      console.error(`plan start: ${e.message.split('\n')[0]}`);
      return 1;
    }
  }
  if (sub === 'next' && rest.includes('--auto')) return planRun(rest.filter((a) => a !== '--auto'), 'next --auto');
  // Plain `plan next` acts as a run (decision amendment 2026-12-04); only `plan next --json` still reads.
  if (sub === 'next' && !rest.includes('--json')) return planRun(rest, 'next');
  if (sub === 'attempt') return forward(['attempt', ...rest]);
  // `plan stop [plan]`: a named plan must be the one the run is on, so a call meant for one run never ends another.
  if (sub === 'stop' && rest.length <= 1 && !rest[0]?.startsWith('--')) {
    if (rest.length) {
      const project = repoRoot(process.cwd());
      const run = activeRun(project) ?? (lastRun(project)?.endReason === 'timeout' ? lastRun(project) : null);
      if (run && path.resolve(process.cwd(), rest[0]) !== path.resolve(project, run.plan)) {
        console.error(`plan stop: the ${run.endedAt ? 'run that timed out' : 'active run'} is on ${run.plan}, not ${rest[0]}; nothing is ended. End that run with: go-getter plan stop ${run.plan}`);
        return 1;
      }
    }
    return forward(['end']);
  }
  return undefined;
}

export default async function planCommand({ args, shared, io }) {
  // status and next write through `io` so the all-plans read can keep each plan's stdout and stderr apart
  const out = io?.out ?? console.log;
  const err = io?.err ?? console.error;
  const [sub, ...rest] = args;
  if (sub === 'run') return planRun(rest);
  if (sub === 'queue') return planQueue(rest);
  if (sub === 'state') return planState(rest);
  if (sub === 'finish-step') return planFinishStep(rest);
  if (sub === 'brief' || sub === 'wave') return planBriefWave(sub, rest);
  if (sub === 'review-packet') return planReviewPacket(rest);
  if (sub === 'drive') return planDrive(rest);
  if (sub === 'issue') {
    const o = parseIssueArgs(rest);
    if (!o) {
      console.error(USAGE);
      return 2;
    }
    try {
      const cwd = process.cwd();
      const project = repoRoot(cwd);
      const file = resolvePlan(cwd, o.plan);
      const text = o.stdin ? await readStdin() : o.text;
      const r = await planIssue(project, file, relPlan(cwd, file), o.verb, o.id, { dryRun: o.dryRun, text, reason: o.reason });
      if (r.ok) console.log(r.message);
      else console.error(`plan issue ${o.verb}: ${r.error}`);
      return r.ok ? 0 : 1;
    } catch (err) {
      console.error(`plan issue ${o.verb}: ${err.message.split('\n')[0]}`);
      return 1;
    }
  }
  if (sub === 'draft') {
    const o = { goal: [] };
    for (let i = 0; i < rest.length; i++) {
      if (['--planner', '--reviewer', '--risk'].includes(rest[i]) && rest[i + 1] !== undefined) o[rest[i].slice(2)] = rest[++i];
      else if (rest[i].startsWith('--')) o.bad = true;
      else o.goal.push(rest[i]);
    }
    if (o.bad || o.goal.length !== 1) {
      console.error(USAGE);
      return 2;
    }
    try {
      const project = repoRoot(process.cwd());
      const r = await draftPlan(project, o.goal[0], {
        planner: o.planner ? commandRunner(o.planner, project) : defaultPlanner,
        reviewer: o.reviewer ? commandRunner(o.reviewer, project) : defaultReviewer,
        risk: o.risk ? JSON.parse(readFileSync(path.resolve(o.risk), 'utf8')) : {},
      });
      if (r.stopped) {
        console.error(`plan draft: stopped at "${r.stopped.question}": ${r.stopped.triggers.map((t) => `${t.trigger} (${t.reason})`).join('; ')}`);
        return 3;
      }
      const rel = path.relative(process.cwd(), r.file);
      console.log(`${rel}: ${r.steps} steps, ${r.defaulted.length} defaulted decision${r.defaulted.length === 1 ? '' : 's'} logged as drafts\nnot started: a person approves the plan once with: go-getter plan approve ${rel}`);
      return 0;
    } catch (e) {
      console.error(`plan draft: ${e.message.split('\n')[0]}`);
      return 1;
    }
  }
  if (sub === 'approval-question') {
    try {
      const { approvalQuestion } = await import('../plan-question.mjs');
      console.log(JSON.stringify(approvalQuestion(resolvePlan(process.cwd(), rest[0])), null, 2));
      return 0;
    } catch (e) {
      console.error(`plan approval-question: ${e.message.split('\n')[0]}`);
      return 1;
    }
  }
  if (sub === 'approve') {
    if (rest.length > 1 || rest[0]?.startsWith('--')) {
      console.error(USAGE);
      return 2;
    }
    try {
      const file = resolvePlan(process.cwd(), rest[0]);
      const by = process.env.GIT_AUTHOR_NAME || execFileSync('git', ['config', 'user.name'], { env: cleanGitEnv(process.env), encoding: 'utf8' }).trim();
      const r = approvePlan(file, { by });
      console.log(r.changed ? `${path.relative(process.cwd(), file)}: ${r.text}` : `already ${r.text}`);
      console.log(`\n${formatSheet(r.sheet, { id: r.id, rel: path.relative(process.cwd(), file) })}`);
      const { isCommand, parsesAsShell } = await import('../work/accept.mjs');
      const prose = readPlan(file).steps.filter((s) => s.accept && isCommand(s.accept) && !parsesAsShell(s.accept)).map((s) => s.id);
      if (prose.length) console.log(`\nwarning: Accept of ${prose.join(', ')} is prose, not a shell command, so \`work accept\` will fail on it; put a command in Accept and the prose in a Criteria line`);
      return 0;
    } catch (e) {
      console.error(`plan approve: ${e.message.split('\n')[0]}`);
      return 1;
    }
  }
  // Autonomy is a property of an approved plan (draft decision plan-autonomy): these spellings drive the same run record `go-getter run`
  // writes, so the stops, the bounds and the hook's person-only rules (`stop`, `--grant`) are one mechanism, not two.
  const auto = await autonomy(sub, rest);
  if (auto !== undefined) return auto;
  const opts = ['status', 'next', 'start', 'done'].includes(sub) ? parseArgs(sub, rest) : null;
  if (!opts) {
    console.error(USAGE);
    return 2;
  }
  const cwd = process.cwd();
  // status and next with no plan named read every active plan, one header each; start and done need a name.
  if (!opts.plan && !shared && (sub === 'status' || sub === 'next')) {
    const root = repoRoot(cwd);
    const active = activePlanFiles(root);
    if (active.length > 1) {
      if (opts.json) {
        console.error(`plan ${sub}: --json with several plans in docs/plans needs one named (${active.join(', ')})`);
        return 1;
      }
      // the plans share one staleness check, so the fetch and the warning happen once, not once per plan
      const stale = planStaleness(root);
      const warning = staleWarning(stale, branchOf(cwd));
      if (warning) console.error(warning);
      let code = 0;
      let anyReady = false;
      for (const rel of active) {
        const stdout = [];
        const stderr = [];
        const io = { out: (...a) => stdout.push(format(...a)), err: (...a) => stderr.push(format(...a)) };
        const c = await planCommand({ args: [sub, path.join(root, rel), ...(opts.fromDefault ? ['--from-default'] : [])], shared: { stale }, io });
        code = Math.max(code, c);
        const text = stdout.join('\n');
        const empty = sub === 'next' && c === 0 && /^no step is ready/.test(text);
        if (!empty) anyReady = true;
        if (sub === 'status' || !empty || c !== 0) console.log(`== ${rel}${text ? `\n${text}` : ''}`);
        for (const line of stderr) console.error(line);
      }
      if (sub === 'next' && !anyReady) console.log('no step is ready in any plan: every pending step needs one that is not done');
      return code;
    }
  }
  try {
    const file = resolvePlan(cwd, opts.plan);
    const rel = path.relative(cwd, file);
    const source = trackerSource(file, { project: repoRoot(cwd), name: rel });
    if (sub === 'start') {
      const known = await callSource(source, 'list');
      const states = known.ok ? new Map(known.result.steps.map((s) => [s.id, s.state])) : undefined;
      const r = startStep(cwd, file, opts.id, { worktree: opts.worktree, states });
      const here = repoRoot(cwd);
      noteBranch(here, path.relative(here, realpathSync(file)).split(path.sep).join('/'), branchOf(here));
      if (r.worktree) console.log(`${r.worktree.path} (${r.worktree.branch})`);
      console.log(r.changed ? `${opts.id}: [~] in ${path.relative(cwd, r.file)}` : `${opts.id}: already in progress`);
      console.log(`\n${formatBrief(r.file, opts.id, r.worktree ? r.worktree.path : repoRoot(cwd))}`);
      return 0;
    }
    if (sub === 'done') {
      const { doneGate } = await import('../work/accept.mjs'); // loaded here: accept.mjs imports plan.mjs
      const real = realpathSync(file);
      const gate = doneGate(repoRoot(path.dirname(real)), real, opts.id); // the plan's repository, not the caller's: a plan of another checkout keeps its Accept gate
      if (!gate.ok) {
        console.error(`${opts.id}: ${gate.reason}; marker unchanged`);
        return 1;
      }
      const r = doneStep(cwd, file, opts.id);
      if (r.ok) {
        console.log(r.changed ? `${opts.id}: check passed; [x] in ${rel}` : `${opts.id}: already done`);
        return 0;
      }
      console.error(`${opts.id}: check failed (${r.check}); marker unchanged\n${r.output}`);
      return 1;
    }
    const stale = shared?.stale ?? planStaleness(repoRoot(cwd));
    const warning = shared ? null : staleWarning(stale, branchOf(cwd));
    if (warning) err(warning);
    if (opts.fromDefault && stale.base) {
      const plan = planFromDefault(repoRoot(cwd), file, stale.base);
      const result = sub === 'status' ? planStatus(plan) : nextSteps(plan, undefined, unitStates(repoRoot(cwd)));
      const stops = sub === 'next' && !result.length ? nextStops(plan, unitStates(repoRoot(cwd))) : [];
      out(opts.json ? JSON.stringify(stops.length ? { stop: stops[0], stops } : result, null, 2) : sub === 'status' ? formatStatus(result) : formatNext(result, stops));
      return 0;
    }
    const listed = await callSource(source, 'list');
    if (!listed.ok) {
      err(listed.error.code === 'invalid-plan' ? 'plan: the plan does not parse:' : `plan: ${listed.error.message}`);
      for (const p of listed.error.problems ?? []) err(`  ${p}`);
      return 1;
    }
    const plan = { file: rel, steps: listed.result.steps };
    const result = sub === 'status' ? await withClaims(repoRoot(cwd), file, planStatus(plan)) : nextSteps(plan, undefined, unitStates(repoRoot(cwd)));
    const stops = sub === 'next' && !result.length ? nextStops(plan, unitStates(repoRoot(cwd))) : [];
    if (sub === 'status' && opts.json) result.stale = stale.skipped ? null : stale.stale;
    const run = sub === 'status' ? activeRun(repoRoot(cwd)) : null;
    if (run && run.plan === rel.split(path.sep).join('/')) {
      if (opts.json) result.run = run;
      else result.runLine = `run active: through step ${run.through}, steps ${run.steps.join(', ')}, times out ${run.timeoutAt}${run.spendCapUsd ? `, spend cap $${run.spendCapUsd}` : ''}`;
    }
    out(opts.json ? JSON.stringify(stops.length ? { stop: stops[0], stops } : result, null, 2) : (sub === 'status' ? formatStatus(result) : formatNext(result, stops)) + (result.runLine ? `\n${result.runLine}` : ''));
    return 0;
  } catch (e) {
    err(`plan: ${(e.stderr?.toString().trim() || e.message).split('\n')[0]}`);
    return 1;
  }
}
