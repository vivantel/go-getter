// `plan finish-step <id>`: the bookkeeping of one finished step in one call. The step's Check runs in the checkout of the step's `Repo`
// (a plan may live in one repository and name steps of another); on green the marker, a dated `Progress` line naming that checkout's
// commit and the State section are written, and the plan file is committed and pushed in the plan's own repository. On red nothing is
// written. The Check and the Accept gate are `plan done`'s own (`doneStep`, `doneGate`). A call on a step already `[x]` whose plan file
// is uncommitted or unpushed finishes what an earlier call left (a failed State write, commit or push), and says so.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readPlan, doneStep, stemOf } from '../plan.mjs';
import { cleanGitEnv, defaultBranch } from '../git-env.mjs';
import { scopesOverlap } from '../work/scope.mjs';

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
// with no directory given is an error that names the flag: no sibling directory is guessed. A `--repo-dir` must be a checkout of the
// step's `Repo` (of the plan's repository when the step names none: the project itself, a linked worktree or a pool slot of it, told
// by the git common directory), so a green Check is never credited to a commit of another repository.
const commonDir = (dir) => {
  const common = quiet(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return common && existsSync(common) ? realpathSync(common) : null;
};

export function checkDir(project, repo, repoDir, cwd = project) {
  const answers = (names) => names.has(repo) || names.has(repo.split('/').pop());
  if (repoDir) {
    const dir = path.resolve(cwd, repoDir);
    const top = existsSync(dir) ? quiet(dir, 'rev-parse', '--show-toplevel') : '';
    if (!top) throw new Error(`--repo-dir ${repoDir} is not a git checkout`);
    const names = repoNames(top);
    if (repo && !answers(names)) throw new Error(`--repo-dir ${repoDir} is a checkout of ${[...names].join(', ')}, not of the step's Repo: ${repo}; name a checkout of ${repo}`);
    if (!repo && (!commonDir(top) || commonDir(top) !== commonDir(project))) throw new Error(`the step names no Repo, so its Check runs in the plan's repository; --repo-dir ${repoDir} is not a checkout of the plan's repository: drop the flag, name a worktree of it, or add Repo to the step`);
    return dir;
  }
  const names = repoNames(project);
  if (!repo || answers(names)) return project;
  throw new Error(`the step has Repo: ${repo}, which is not this project (${[...names].join(', ')}); name its checkout with --repo-dir <path>`);
}

// The uncommitted paths of a checkout, the plan file left out (`plan start` leaves its `[~]` uncommitted): { tracked, untracked }.
function uncommitted(dir, file) {
  const top = quiet(dir, 'rev-parse', '--show-toplevel');
  let out = '';
  try {
    out = execFileSync('git', ['status', '--porcelain'], { cwd: top, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { /* not readable: nothing is claimed */ }
  const lines = out.split('\n').filter((l) => l && path.join(realpathSync(top), l.slice(3)) !== file);
  return { tracked: lines.filter((l) => !l.startsWith('??')).map((l) => l.slice(3)), untracked: lines.filter((l) => l.startsWith('??')).length };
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

// A step's own lines, and the Progress line `finishStep` writes under it.
const stepText = (text, step) => {
  const lines = text.split('\n');
  let end = step.line;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end]) && !/^---\s*$/.test(lines[end])) end++;
  return lines.slice(step.line, end).join('\n');
};
const OWN_PROGRESS = /^Progress: \d{4}-\d{2}-\d{2} done at \S+ [0-9a-f]{4,40}\b.*; Check passed\.$/;
// Whether the step holds a Progress line of `finishStep` that `committed` (the plan as HEAD has it) lacks: the line of a Check that ran
// since the last commit. A line HEAD already has is of an earlier finish, and says nothing of a step reopened and marked again.
const newProgress = (text, step, committed) => {
  const count = (lines, line) => lines.filter((l) => l === line).length;
  const now = text.split('\n');
  const before = committed.split('\n');
  return stepText(text, step).split('\n').some((l) => OWN_PROGRESS.test(l) && count(now, l) > count(before, l));
};
// A path or id as one shell word of a printed command: quoted when it holds anything but plain characters (a space, a quote).
const word = (s) => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`);

// { ok: true, line } | { ok: true, already: true, line? } | { ok: false, check, output } (a red Check; nothing written). Throws on a
// refusal, and on a failed commit or push with what was already written and the command that finishes it (the same call again).
// `project` is the repository of the plan file, never of the caller's directory: the Accept gate and the commit belong to the plan.
// `writeState(file, again)` is the writer `plan state` uses (`again` is the call that finishes the step, for its error); `gate(project, file, id)` is `plan done`'s Accept gate.
// `beside` names the paths other workers of a shared checkout are writing (`plan drive`): their uncommitted changes do not refuse the
// step, unless the step's own Scope covers them too.
export async function finishStep({ project, file, id, repoDir, cwd = project, push = true, beside = [], now = new Date(), gate, writeState }) {
  const rel = path.relative(project, file).split(path.sep).join('/');
  // The call that finishes it, as it was made: the plan from the caller's directory, with the checkout and --no-push it named.
  const again = `go-getter plan finish-step ${word(id)} ${word(path.relative(cwd, file).split(path.sep).join('/'))}${repoDir ? ` --repo-dir ${word(repoDir)}` : ''}${push ? '' : ' --no-push'}`;
  // Guardrail no-commits-on-the-default-branch: refused before the Check runs and before anything is written.
  const branch = quiet(project, 'branch', '--show-current');
  const base = defaultBranch(project);
  if (branch && (base.known ? branch === base.name : ['main', 'master'].includes(branch))) {
    throw new Error(`${rel} is on the default branch (${branch}), where a step is never committed or pushed; nothing is written. Switch to a work branch (git switch -c docs/<slug>), then: ${again}`);
  }
  const step = readPlan(file).steps.find((s) => s.id === id);
  if (!step) throw new Error(`no step ${id} in ${path.relative(cwd, file)}`);
  const refusal = gate(project, file, id);
  if (!refusal.ok) throw new Error(`${refusal.reason}; marker unchanged`);

  const dirty = () => quiet(project, 'status', '--porcelain', '--', rel) !== '';
  // Whether the last commit of the plan file is on the remote branch (true where there is no origin: nothing to push to).
  const pushed = () => {
    const last = quiet(project, 'log', '-1', '--format=%H', '--', rel);
    if (!last || !branch || !quiet(project, 'remote', 'get-url', 'origin')) return true;
    try {
      git(project, 'merge-base', '--is-ancestor', last, `refs/remotes/origin/${branch}`);
      return true;
    } catch {
      return false;
    }
  };
  const land = (written, why, mustPush) => {
    let committed = false;
    if (dirty()) {
      try {
        git(project, 'add', '--', rel);
        git(project, 'commit', '-q', '-m', `docs(plans): step ${id} of ${stemOf(file)} done\n\nWhy: ${why}`, '--', rel);
        committed = true;
      } catch (e) {
        throw new Error(`${written} but the commit failed (${firstLine(e)}); fix that, then run it again to commit${push ? ' and push' : ''}: ${again}`);
      }
    }
    const commit = git(project, 'rev-parse', '--short', 'HEAD');
    const pushing = push && (mustPush || !pushed());
    if (pushing) {
      try {
        git(project, 'push', '-q', 'origin', 'HEAD');
      } catch (e) {
        throw new Error(`${written} and committed (${commit}) but the push failed (${firstLine(e)}); fix that, then run it again to push: ${again}`);
      }
    }
    return { commit, committed, pushing };
  };

  // Already `[x]`: finish what an earlier call left (State, commit, push), or report that nothing is left.
  if (step.marker === 'x') {
    const wasDirty = dirty();
    if (!wasDirty && (!push || pushed())) return { ok: true, already: true };
    // Only what this command wrote is committed as "done": its own Progress line, written since the last commit, says the Check ran. A
    // marker set by hand, by another command, or left by a call that ended before the Progress line has none; a step finished once,
    // reopened and marked again by hand has only the line of the earlier finish, which HEAD already holds.
    if (wasDirty && !newProgress(readFileSync(file, 'utf8'), step, quiet(project, 'show', `HEAD:${rel}`))) {
      throw new Error(`step ${id} is [x] in ${rel} and uncommitted, but has no Progress line of finish-step that the last commit lacks ("Progress: <date> done at <repo> <sha>; Check passed."), so no Check of it since then is recorded; nothing is committed. Set its marker back to [ ] and run: ${again}; or, when it was finished another way, commit ${rel} yourself`);
    }
    if (wasDirty) await writeState(file, again);
    const r = land(`step ${id} is [x] in ${rel}`, 'the step was already marked done, and an earlier call left the plan file uncommitted; the next session reads the marker, the Progress line and the State section from the branch.', false);
    const did = [r.committed ? `committed ${r.commit}` : null, r.pushing ? 'pushed' : null].filter(Boolean).join(', ');
    return { ok: true, already: true, line: `${id}: already [x] in ${rel}; an earlier call left it ${wasDirty ? 'uncommitted' : 'unpushed'}: ${did || 'nothing left to do'}${push ? '' : ', not pushed (--no-push)'}` };
  }

  const repo = step.fields?.Repo?.trim();
  const dir = checkDir(project, repo, repoDir, cwd);
  // The Progress line credits the Check to the checkout's HEAD, so work the commit lacks is refused before the Check runs.
  const loose = uncommitted(dir, file);
  const own = step.scope ?? [];
  const others = loose.tracked.filter((f) => beside.length && scopesOverlap(beside, [f]) && !(own.length && scopesOverlap(own, [f])));
  loose.tracked = loose.tracked.filter((f) => !others.includes(f));
  if (loose.tracked.length) {
    throw new Error(`the checkout ${repoDir ?? '.'} has ${loose.tracked.length} uncommitted change${loose.tracked.length > 1 ? 's' : ''} (${loose.tracked[0]}${loose.tracked.length > 1 ? ', ...' : ''}), so its HEAD is not what the Check would pass on; nothing is written. Commit them there, then: ${again}`);
  }
  const r = doneStep(dir, file, id);
  if (!r.ok) return r;
  const sha = git(dir, 'rev-parse', '--short', 'HEAD');
  const where = repo || [...repoNames(dir)].pop();
  const outside = [others.length ? `${others.length} path${others.length > 1 ? 's' : ''} of other workers` : null, loose.untracked ? `${loose.untracked} untracked path${loose.untracked > 1 ? 's' : ''}` : null].filter(Boolean).join(' and ');
  const extra = outside ? ` with ${outside} outside the commit` : '';
  const after = readPlan(file).steps.find((s) => s.id === id);
  writeFileSync(file, addStepLine(readFileSync(file, 'utf8'), after, `Progress: ${now.toISOString().slice(0, 10)} done at ${where} ${sha}${extra}; Check passed.`));
  await writeState(file, again);
  const { commit } = land(`[x], Progress and State are written in ${rel}`, `its Check passed in ${where} at ${sha}${extra}, so the marker, the Progress line and the State section say so where the next session reads them.`, true);
  return { ok: true, line: `${id}: check passed in ${where} at ${sha}${extra}; [x] in ${rel}, committed ${commit}${push ? ', pushed' : ', not pushed (--no-push)'}` };
}
