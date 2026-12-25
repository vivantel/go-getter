// `plan drive [plan]`: a PROTOTYPE of the run loop as a script. `run-plan` has a model session do the loop (read the next step, start
// agents, commit, run the Check, mark the step, start the reviewer); in a trial that session used about 70% of a run's tokens. Here
// the loop is code and a model is called only for the work: one headless worker per group of a wave, one reviewer per review step,
// one more worker when a handoff is BLOCKED, a Check is red or a review has an important finding. Anything else stops the drive
// with exit 1 and the reason: there is no judgment between steps, by design.
//
// It calls this package's own commands (plan run, wave, brief, finish-step, review-packet, stop), so each rule stays in one place.
// Limits of the prototype: the workers are Claude Code headless sessions (`claude -p --agent <role>`), they share one checkout, nothing
// is pushed and no pull request is opened.
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readPlan, stemOf } from '../plan.mjs';
import { cleanGitEnv, defaultBranch } from '../git-env.mjs';
import { REVIEW_FORMAT } from './brief-format.mjs';

const REVIEW_ASK = 'Ask, with file:line: does it do what the spec says and nothing else; siblings left; conflicts with decisions and guardrails; empty, resume and reconnect cases; tests that pass with the change removed.';
const READ_TOOLS = 'Read,Glob,Grep';
const WORK_TOOLS = 'Read,Write,Edit,Glob,Grep,Bash';
const NO_COMMIT = 'Do not commit and do not mark the step: the driver of this run commits your files and runs the Check. Other workers write other paths of this checkout at the same time; leave their files alone.';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// One child process to its end: { code, stdout, stderr }. Never throws; a command that cannot start has code 127.
function exec(cmd, args, { cwd, env = process.env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: `${stderr}${e.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

// The caller's extra arguments without any `--allowedTools <list>`: a reviewer keeps the read-only tools the drive gives it.
const withoutAllowedTools = (args) => args.filter((a, i) => !/^--allowed-?[tT]ools$/.test(a) && !/^--allowed-?[tT]ools$/.test(args[i - 1] ?? ''));

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const firstLine = (s) => String(s ?? '').trim().split('\n')[0];

// The result word of a worker's handoff, and the verdict word and important findings of a reviewer's reply.
export const handoffResult = (text) => /^\s*result:\s*(DONE|PARTIAL|BLOCKED)\b/mi.exec(String(text ?? ''))?.[1]?.toUpperCase() ?? null;
export const reviewVerdict = (text) => /^\W*(PASS|NOTES|BLOCK)\b/m.exec(String(text ?? ''))?.[1] ?? 'NOTES';
// A reply as the verdict file holds it: from its verdict line on, since a plan's Check reads the first line; NOTES when it has none.
export function verdictFirst(text) {
  const lines = String(text ?? '').trim().split('\n');
  const at = lines.findIndex((l) => /^\W*(PASS|NOTES|BLOCK)\b/.test(l));
  return at < 0 ? `NOTES\n${lines.join('\n')}` : [lines[at].replace(/^\W+/, '').replace(/^(PASS|NOTES|BLOCK)[*_`]+/, '$1'), ...lines.slice(at + 1)].join('\n');
}
export const importantFindings = (text) => String(text ?? '').split('\n').filter((l) => /,\s*important\s*,/i.test(l));

// Tokens and cost of one headless session, from the JSON it prints: every model it used, its subagents included.
export function sessionUsage(result) {
  const models = Object.values(result?.modelUsage ?? {});
  const tokens = models.reduce((n, m) => n + (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0), 0);
  return { tokens, usd: result?.total_cost_usd ?? 0 };
}

export async function drive({ project, file, cliPath, claude = 'claude', claudeArgs = [], maxConcurrent = 3, log = (line) => console.error(line) }) {
  const rel = path.relative(project, file).split(path.sep).join('/');
  const stem = stemOf(file);
  const cli = (...args) => exec(process.execPath, [cliPath, ...args], { cwd: project });
  const sessions = [];
  const done = [];
  const stop = async (reason) => {
    log(`drive: stopped: ${reason}`);
    return { ok: false, reason, done, sessions };
  };

  // A step is never committed on the default branch (finish-step refuses there), so the drive leaves it before anything else.
  const branch = git(project, 'branch', '--show-current');
  const base = defaultBranch(project);
  if (branch && (base.known ? branch === base.name : ['main', 'master'].includes(branch))) {
    const work = `run/${stem}`;
    try { git(project, 'switch', '-c', work); } catch { git(project, 'switch', work); }
    log(`drive: on the default branch (${branch}); working on ${work}`);
  }
  const startSha = git(project, 'rev-parse', 'HEAD');

  const opened = await cli('plan', 'run', rel, '--json');
  const first = parse(opened.stdout);
  if (first?.stop) return stop(`${first.stop.code} (${first.stop.class}): ${first.stop.reason}`);
  if (opened.code !== 0 && !first) return stop(firstLine(opened.stderr) || `plan run exited ${opened.code}`);

  // One headless session; its text reply, or null when it did not run to an end.
  const session = async ({ role, label, prompt, readOnly = false, addDir }) => {
    const hasRole = existsSync(path.join(project, '.claude', 'agents', `${role}.md`));
    // A worker session gets only the tools of its work: a top-level session otherwise carries every tool and skill of the host in each
    // request, which made a driven worker cost more than the same worker as a subagent.
    const args = ['-p', prompt, '--output-format', 'json', ...(hasRole ? ['--agent', role] : []), '--disable-slash-commands',
      ...(readOnly ? ['--tools', READ_TOOLS, '--permission-mode', 'default', '--allowedTools', READ_TOOLS] : ['--tools', WORK_TOOLS, '--permission-mode', 'acceptEdits']),
      ...(addDir ? ['--add-dir', addDir] : []), ...(readOnly ? withoutAllowedTools(claudeArgs) : claudeArgs)];
    const started = Date.now();
    const r = await exec(claude, args, { cwd: project });
    const result = parse(r.stdout);
    const usage = sessionUsage(result);
    sessions.push({ role, label, seconds: Math.round((Date.now() - started) / 1000), exit: r.code, ...usage });
    log(`drive: ${role} ${label}: exit ${r.code}, ${usage.tokens} tokens, $${usage.usd.toFixed(2)}`);
    return r.code === 0 && typeof result?.result === 'string' ? result.result : null;
  };

  const briefOf = async (id) => parse((await cli('plan', 'brief', id, rel, '--json')).stdout);
  const ownOf = (tail) => (/^Own:\s*(.+)$/m.exec(tail ?? '')?.[1] ?? '').split(/\s*,\s*/).map((p) => p.trim()).filter((p) => p && p !== 'none');
  const stepOf = (id) => readPlan(file).steps.find((s) => s.id === id);

  // Workers of a wave end at different times in one checkout; what follows a worker (git add, commit, finish-step) runs for one step
  // at a time, or two of them meet in git's index and in the plan file.
  let queue = Promise.resolve();
  const oneAtATime = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };

  // Commit what a step's worker wrote under its Own paths, then let finish-step run the Check and do the bookkeeping.
  const finish = (id, own, subject) => oneAtATime(() => finishNow(id, own, subject));
  const finishNow = async (id, own, subject) => {
    const paths = own.filter((p) => existsSync(path.join(project, p)));
    if (paths.length) {
      try {
        git(project, 'add', '-A', '--', ...paths);
        if (git(project, 'diff', '--cached', '--name-only')) git(project, 'commit', '-q', '-m', subject);
      } catch (e) {
        return { ok: false, why: firstLine(e.stderr ?? e.message) };
      }
    }
    const f = await cli('plan', 'finish-step', id, rel, '--no-push');
    return f.code === 0 ? { ok: true } : { ok: false, why: `${firstLine(f.stderr)}\n${f.stdout.trim().split('\n').slice(-20).join('\n')}` };
  };

  // A group of work steps: one worker for the group; one more, with what went wrong, when it is BLOCKED or its Check is red.
  const work = async (group) => {
    const briefs = [];
    for (const id of group.steps) briefs.push({ id, ...(await briefOf(id)) });
    if (briefs.some((b) => !b.tail)) return `no brief for step ${group.steps.join(', ')}`;
    const role = group.executor ?? 'implementer';
    const hasRole = existsSync(path.join(project, '.claude', 'agents', `${role}.md`));
    const body = `${hasRole ? '' : `${briefs[0].head}\n\n`}${briefs.map((b) => b.tail).join('\n\n')}\n\n${NO_COMMIT}`;
    let trouble = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await session({ role, label: `step ${group.steps.join(', ')}${attempt ? ' (second worker)' : ''}`, prompt: trouble ? `${body}\n\nPrevious handoff or failure, from a worker before you; its files are in the checkout:\n${trouble}` : body });
      if (reply === null) { trouble = 'the worker session did not finish'; continue; }
      if (handoffResult(reply) === 'BLOCKED') { trouble = reply; continue; }
      trouble = null;
      for (const b of briefs) {
        const step = stepOf(b.id);
        const f = await finish(b.id, ownOf(b.tail), `feat(${stem}): step ${b.id} ${step?.title ?? ''}`.trim());
        if (!f.ok) { trouble = `finish-step ${b.id} failed:\n${f.why}`; break; }
        if (!done.includes(b.id)) done.push(b.id);
      }
      if (!trouble) return null;
    }
    return `step ${group.steps.join(', ')}: ${firstLine(trouble)}`;
  };

  // A review step: a fresh read-only reviewer on the packet of the steps done so far; an important finding gets one fixing worker
  // and a second reviewer on the change since. A second BLOCK stops the drive.
  const review = async (group) => {
    const id = group.steps[0];
    const brief = await briefOf(id);
    const target = ownOf(brief?.tail)[0] ?? `docs/reviews/${stem}-${id}.md`;
    const reviewed = done.filter((d) => !group.steps.includes(d));
    if (!reviewed.length) return `review step ${id}: no step of this drive is done, so there is nothing to review`;
    const rounds = [];
    let since = null;
    let findingsFile = null;
    for (let round = 0; round < 2; round += 1) {
      const out = mkdtempSync(path.join(tmpdir(), 'gg-drive-review-'));
      const packet = await cli('plan', 'review-packet', reviewed.join(','), rel, '--out', out, ...(since ? ['--since', since, '--findings', findingsFile] : ['--base', startSha]), '--json');
      if (packet.code !== 0) return `review step ${id}: ${firstLine(packet.stderr)}`;
      const reply = await session({ role: 'reviewer', label: `step ${id}${round ? ' (second round)' : ''}`, readOnly: true, addDir: out,
        prompt: `Review a change. Read ${out}/spec.md, ${out}/diff.patch and ${out}/rules.md, and the files of the repository they name; nothing tells you the author's reasoning, on purpose.\n${REVIEW_ASK}\n${brief?.tail ?? ''}\nReply ${REVIEW_FORMAT}.` });
      if (reply === null) return `review step ${id}: the reviewer session did not finish`;
      rounds.push(reply.trim());
      const important = importantFindings(reply);
      if (reviewVerdict(reply) !== 'BLOCK' && !important.length) break;
      if (round === 1) return `review step ${id}: a second review still has ${reviewVerdict(reply) === 'BLOCK' ? 'a BLOCK' : 'an important finding'}`;
      since = git(project, 'rev-parse', 'HEAD');
      findingsFile = path.join(out, 'findings.md');
      writeFileSync(findingsFile, `${reply.trim()}\n`);
      const own = [...new Set((await Promise.all(reviewed.map(briefOf))).flatMap((b) => ownOf(b?.tail)))];
      const fixed = await session({ role: 'implementer', label: `fix for review of step ${id}`, prompt: `Goal: fix the findings marked important in ${findingsFile}, each with a test that fails without the fix.\nOwn: ${own.join(', ')}\nChecks: the tests of the files you change.\n${NO_COMMIT}`, addDir: out });
      if (fixed === null || handoffResult(fixed) === 'BLOCKED') return `review step ${id}: the fix for an important finding did not finish`;
      try {
        const paths = own.filter((p) => existsSync(path.join(project, p)));
        if (!paths.length) return `review step ${id}: the reviewed steps name no path to fix`;
        git(project, 'add', '-A', '--', ...paths);
        if (git(project, 'diff', '--cached', '--name-only')) git(project, 'commit', '-q', '-m', `fix(${stem}): findings of the review of step ${id}`);
        else return `review step ${id}: the fix changed nothing`;
      } catch (e) {
        return `review step ${id}: ${firstLine(e.stderr ?? e.message)}`;
      }
    }
    const abs = path.join(project, target);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, rounds.length === 1 ? `${verdictFirst(rounds[0])}\n` : `${verdictFirst(rounds[1])}\n\nFirst round, fixed before the reply above:\n\n${verdictFirst(rounds[0])}\n`);
    const f = await finish(id, [target], `docs(${stem}): review verdict of step ${id}`);
    if (!f.ok) return `review step ${id}: ${firstLine(f.why)}`;
    done.push(id);
    return null;
  };

  const isReview = (group) => group.executor === 'reviewer' || group.steps.every((id) => stepOf(id)?.class === 'review');
  for (;;) {
    const scheduled = parse((await cli('plan', 'wave', rel, '--json')).stdout);
    if (!scheduled) return stop('plan wave gave no answer');
    const wave = scheduled.waves?.[0];
    if (!wave) {
      const held = scheduled.held?.[0];
      if (held) return stop(`step ${held.step} is held: ${held.code}: ${held.reason}`);
      break;
    }
    for (let i = 0; i < wave.groups.length; i += maxConcurrent) {
      const troubles = (await Promise.all(wave.groups.slice(i, i + maxConcurrent).map((g) => (isReview(g) ? review(g) : work(g))))).filter(Boolean);
      if (troubles.length) return stop(troubles.join('; '));
    }
  }
  await cli('plan', 'stop', rel);
  return { ok: true, done, sessions };
}

export function driveReport({ ok, reason, done, sessions }) {
  const tokens = sessions.reduce((n, s) => n + s.tokens, 0);
  const usd = sessions.reduce((n, s) => n + s.usd, 0);
  return [
    ...sessions.map((s) => `${s.role} ${s.label}: ${s.seconds} s, ${s.tokens} tokens, $${s.usd.toFixed(2)}${s.exit ? `, exit ${s.exit}` : ''}`),
    `drive: ${ok ? 'finished' : `stopped (${reason})`}; steps done: ${done.length ? done.join(', ') : 'none'}; ${sessions.length} model sessions, ${tokens} tokens, $${usd.toFixed(2)}`,
  ].join('\n');
}
