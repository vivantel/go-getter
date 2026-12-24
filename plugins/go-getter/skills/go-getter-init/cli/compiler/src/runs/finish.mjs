// `plan finish-step <id>`: the bookkeeping of one finished step in one call. The step's Check runs in the checkout of the step's `Repo`
// (a plan may live in one repository and name steps of another); on green the marker, a dated `Progress` line naming that checkout's
// commit and the State section are written, and the plan file is committed and pushed in the plan's own repository. On red nothing is
// written. The Check and the Accept gate are `plan done`'s own (`doneStep`, `doneGate`).
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readPlan, doneStep, stemOf } from '../plan.mjs';
import { cleanGitEnv } from '../git-env.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const quiet = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return '';
  }
};
const firstLine = (e) => (e.stderr?.toString().trim() || e.message).split('\n')[0];

// The names a checkout answers to: its directory, its main checkout's directory (a worktree is named after its slot) and its origin.
export function repoNames(root) {
  const names = new Set([path.basename(root)]);
  const common = quiet(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common && path.basename(common) === '.git') names.add(path.basename(path.dirname(common)));
  const origin = /([^/:]+?)(?:\.git)?\/?$/.exec(quiet(root, 'remote', 'get-url', 'origin'))?.[1];
  if (origin) names.add(origin);
  return names;
}

// Where the step's Check runs: `--repo-dir` when given, else the plan's project when `Repo` is absent or names it. Another repository
// with no directory given is an error that names the flag: no sibling directory is guessed.
export function checkDir(project, repo, repoDir, cwd = project) {
  if (repoDir) {
    const dir = path.resolve(cwd, repoDir);
    if (!existsSync(dir) || !quiet(dir, 'rev-parse', '--show-toplevel')) throw new Error(`--repo-dir ${repoDir} is not a git checkout`);
    return dir;
  }
  const names = repoNames(project);
  if (!repo || names.has(repo) || names.has(repo.split('/').pop())) return project;
  throw new Error(`the step has Repo: ${repo}, which is not this project (${[...names].join(', ')}); name its checkout with --repo-dir <path>`);
}

// The plan text with one line added at the end of a step's own lines (before the blank lines that close it).
export function addStepLine(text, step, line) {
  const lines = text.split('\n');
  let end = step.line;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end]) && !/^---\s*$/.test(lines[end])) end++;
  while (end > step.line && lines[end - 1].trim() === '') end--;
  lines.splice(end, 0, line);
  return lines.join('\n');
}

// { ok: true, line } | { ok: true, already: true } | { ok: false, check, output } (a red Check; nothing written). Throws on a refusal,
// and on a failed commit or push with what was already written and the command that finishes it.
// `writeState(file)` is the writer `plan state` uses; `gate(project, file, id)` is `plan done`'s Accept gate.
export async function finishStep({ project, file, id, repoDir, cwd = project, push = true, now = new Date(), gate, writeState }) {
  const step = readPlan(file).steps.find((s) => s.id === id);
  if (!step) throw new Error(`no step ${id} in ${path.relative(cwd, file)}`);
  const repo = step.fields?.Repo?.trim();
  const dir = checkDir(project, repo, repoDir, cwd);
  const refusal = gate(project, file, id);
  if (!refusal.ok) throw new Error(`${refusal.reason}; marker unchanged`);
  const r = doneStep(dir, file, id);
  if (!r.ok) return r;
  if (!r.changed) return { ok: true, already: true };
  const sha = git(dir, 'rev-parse', '--short', 'HEAD');
  const where = repo || [...repoNames(dir)].pop();
  const after = readPlan(file).steps.find((s) => s.id === id);
  writeFileSync(file, addStepLine(readFileSync(file, 'utf8'), after, `Progress: ${now.toISOString().slice(0, 10)} done at ${where} ${sha}; Check passed.`));
  await writeState(file);
  const rel = path.relative(project, file).split(path.sep).join('/');
  const written = `[x], Progress and State are written in ${rel}`;
  try {
    git(project, 'add', '--', rel);
    git(project, 'commit', '-q', '-m', `docs(plans): step ${id} of ${stemOf(file)} done\n\nWhy: its Check passed in ${where} at ${sha}, so the marker, the Progress line and the State section say so where the next session reads them.`, '--', rel);
  } catch (e) {
    throw new Error(`${written} but the commit failed (${firstLine(e)}); fix that, then: git commit ${rel} && git push`);
  }
  const commit = git(project, 'rev-parse', '--short', 'HEAD');
  if (push) {
    try {
      git(project, 'push', '-q', 'origin', 'HEAD');
    } catch (e) {
      throw new Error(`${written} and committed (${commit}) but the push failed (${firstLine(e)}); fix that, then: git push origin HEAD`);
    }
  }
  return { ok: true, line: `${id}: check passed in ${where} at ${sha}; [x] in ${rel}, committed ${commit}${push ? ', pushed' : ', not pushed (--no-push)'}` };
}
