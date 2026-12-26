// `plan review-packet <step>[,<step>...]`: the files a reviewer reads, written into one directory so the reviewer is handed paths and
// not told to read every rule file. `spec.md` is what the plan asks of the step(s), `diff.patch` the change, `rules.md` the guardrails
// and decisions that can apply to it, `packet.json` the same facts as data. The packet narrows the rule files, never the code.
//
// What a rule declares, in the frontmatter this knowledge-base format has (there is no `paths:` or `globs:` key):
//   paths  the path arguments of its builtin checks (`go-getter.enforcement[].run: builtin:<id> path=… paths=… file=… files=… patterns=…`)
//          and `go-getter.restricted-paths`. A check that is a shell command names the tool that runs, not what the rule governs, so it
//          declares no path. `builtin:gitignore-includes` reads `.gitignore`, so it declares that file (its `patterns` are the lines
//          the file must hold; they stay declared too, since a changed path they name is what the rule keeps out of the repository).
//   tags   the `tags` list.
// A rule is left out only when what it declares rules it out:
//   - it declares paths and none matches a changed path (and none of its tags is a tag or Class of the steps), or
//   - it declares tags only, every step names `Tags:`, and none matches.
// Everything else is listed: under Matched with the reason, or under Unscoped when nothing it declares can be compared with this change
// (no paths and no tags, tags only while a step names no `Tags:`, or frontmatter that does not parse). A decision that is superseded or
// expired is not a rule in force and is counted apart.
// Generated paths (see `generatedRoots`) are left out of diff.patch and of the line count that names the depth: the reviewer reads the
// source they are built from. They stay in `changed`, so no rule is left out because of that, and packet.json lists them.
// Limits: a field of spec.md is the first line the plan's parser keeps of it (a continuation line of Do or Context is not carried).
// Deterministic: plan order for steps, path order for rules, no time and no absolute path in any file.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readPlan, stemOf } from '../plan.mjs';
import { cleanGitEnv } from '../git-env.mjs';
import { scopesOverlap } from '../work/scope.mjs';
import { matchesAny } from '../glob.mjs';
import { loadArtifacts } from '../refs.mjs';
import { parseRun } from '../packs.mjs';
import { checkDir } from './finish.mjs';
import { GENERATED_ROOTS } from '../build.mjs';
import { PLUGIN_DIR } from '../emit.mjs';
import { readManifest } from '../manifest.mjs';

// The review depth, from the size of the diff in the packet (added plus removed lines, generated paths not counted) and from `Data:` on a step:
//   light     fewer than LIGHT_BELOW_LINES changed lines and no step carries Data
//   deep      a step carries Data (the change handles classed data), or more than DEEP_ABOVE_LINES changed lines
//   standard  everything between
export const LIGHT_BELOW_LINES = 150;
export const DEEP_ABOVE_LINES = 1000;
export function reviewDepth(changedLines, hasData) {
  if (hasData || changedLines > DEEP_ABOVE_LINES) return 'deep';
  return changedLines < LIGHT_BELOW_LINES ? 'light' : 'standard';
}

export const UNRESTRICTED = 'The reviewer\'s reading of code is unrestricted: this packet narrows the rule files, not the code.';
const PATH_ARGS = ['path', 'paths', 'file', 'files', 'patterns'];
const NOT_IN_FORCE = ['superseded', 'expired'];
const SPEC_FIELDS = ['Do', 'Done-when', 'Check', 'Scope', 'Context'];

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
const quiet = (cwd, ...args) => {
  try {
    return git(cwd, ...args).trim();
  } catch {
    return '';
  }
};
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String).filter(Boolean);
const csv = (v) => list(v).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
const posix = (p) => p.split(path.sep).join('/');

// The paths and globs a rule declares (see the head of this file).
export function declaredPaths(data) {
  const named = [];
  const gg = data?.['go-getter'];
  for (const e of Array.isArray(gg?.enforcement) ? gg.enforcement : []) {
    if (!e?.run) continue;
    let parsed;
    try {
      parsed = parseRun(String(e.run));
    } catch {
      continue;
    }
    if (parsed.kind !== 'builtin') continue;
    for (const k of PATH_ARGS) named.push(...csv(parsed.args[k]));
    if (parsed.id === 'gitignore-includes') named.push('.gitignore');
  }
  const restricted = gg?.['restricted-paths'];
  for (const r of Array.isArray(restricted) ? restricted : [restricted]) named.push(...csv(typeof r === 'object' && r ? r.path : r));
  return [...new Set(named)];
}

// Whether a declared path or glob can name a changed path. Two matchers, and either one saying yes is a match: the gitignore-style one
// the builtin checks use (a pattern with no `/` matches a name at any depth) and the scope one (`scopesOverlap`: containment and globs).
const pathHit = (pattern, changed) => changed.find((c) => matchesAny(c, [pattern]) || scopesOverlap([pattern], [c]));

// One rule against the change: { in: 'matched' | 'unscoped' | 'out', reason }.
export function classifyRule(rule, { changed, tags, everyStepTagged }) {
  if (!rule.parsed) return { in: 'unscoped', reason: 'its frontmatter does not parse' };
  const paths = declaredPaths(rule.data);
  const ruleTags = list(rule.data.tags);
  for (const p of paths) {
    const c = pathHit(p, changed);
    if (c) return { in: 'matched', reason: `path \`${p}\` covers \`${c}\`` };
  }
  const tag = ruleTags.find((t) => tags.includes(t));
  if (tag) return { in: 'matched', reason: `tag \`${tag}\`` };
  if (paths.length) return { in: 'out' };
  if (!ruleTags.length) return { in: 'unscoped', reason: 'declares no path and no tag' };
  if (everyStepTagged) return { in: 'out' };
  return { in: 'unscoped', reason: 'declares tags only, and a step names no Tags to compare' };
}

// The guardrails and decisions of a checkout (not its archive), in path order.
function readRules(dir) {
  return [...loadArtifacts(dir).values()]
    .filter((a) => ['guardrails', 'decisions'].includes(a.type) && !a.file.includes('/archive/'))
    .map((a) => ({ file: a.file, data: a.data, parsed: !/^---\r?\n/.test(a.body) || Object.keys(a.data).length > 0 }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

export function selectRules(dir, context) {
  const out = { matched: [], unscoped: [], leftOut: 0, inactive: 0 };
  for (const rule of readRules(dir)) {
    if (NOT_IN_FORCE.includes(String(rule.data.status ?? ''))) {
      out.inactive++;
      continue;
    }
    const r = classifyRule(rule, context);
    if (r.in === 'out') out.leftOut++;
    else out[r.in].push({ file: rule.file, title: String(rule.data.title ?? '').trim(), reason: r.reason });
  }
  return out;
}

// The default branch's remote ref of a checkout: what origin/HEAD points at, else origin/main or origin/master when one exists.
function defaultBase(dir) {
  const head = quiet(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  if (head) return head;
  const found = ['origin/main', 'origin/master'].find((ref) => quiet(dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`));
  if (!found) throw new Error('cannot tell the default branch (no origin/HEAD, origin/main or origin/master); name the base with --base <ref>');
  return found;
}

const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/'];

// The paths of a checkout that a tool writes and nobody edits by hand, as roots (a file, or a directory with all under it): the files
// `go-getter apply` owns whole (the `files` of its manifest; a file it owns in part, such as AGENTS.md, is source) and, in a go-getter
// source checkout (the plugin directory beside `src/`: what `check generated` rebuilds), the build's GENERATED_ROOTS.
export function generatedRoots(dir) {
  let owned = [];
  try {
    owned = Object.keys(readManifest(dir)?.files ?? {});
  } catch {
    // an unreadable manifest names nothing
  }
  const built = existsSync(path.join(dir, 'src')) && existsSync(path.join(dir, PLUGIN_DIR)) ? GENERATED_ROOTS : [];
  return [...new Set([...owned, ...built])].sort();
}

const total = (files) => {
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  return { added, removed, changed: added + removed };
};

// The change of a range: { patch, lines, changed, generated: { paths, lines } }. Paths are read with `-z`, as they are named: without
// it git C-quotes a name with non-ASCII characters, quotes or tabs, and no declared path would match it. A renamed file names both
// its paths. A file is generated when every path of it is under a root; the patch leaves those roots out.
function readDiff(dir, range, roots) {
  const under = (p) => roots.some((r) => p === r || p.startsWith(`${r}/`));
  const files = [];
  const fields = git(dir, ...DIFF, '--numstat', '-z', ...range).split('\0');
  for (let i = 0; i < fields.length; i++) {
    const m = /^([^\t]*)\t([^\t]*)\t([\s\S]*)$/.exec(fields[i]);
    if (!m) continue;
    const paths = m[3] ? [m[3]] : [fields[++i], fields[++i]]; // a rename: an empty name, then the old and the new path
    files.push({ added: Number(m[1]) || 0, removed: Number(m[2]) || 0, paths, generated: paths.every(under) }); // a binary file counts `-`
  }
  const patch = git(dir, ...DIFF, ...range, '--', '.', ...roots.map((r) => `:(exclude,literal)${r}`));
  const made = files.filter((f) => f.generated);
  return {
    patch,
    lines: total(files.filter((f) => !f.generated)),
    changed: [...new Set(files.flatMap((f) => f.paths))].sort(),
    generated: { paths: [...new Set(made.flatMap((f) => f.paths))].sort(), lines: total(made) },
  };
}

function specText({ rel, steps, repo, depth, lines, range, files, generated, warnings }) {
  const head = [
    `# Review packet: step${steps.length > 1 ? 's' : ''} ${steps.map((s) => s.id).join(', ')} of ${rel}`,
    '',
    UNRESTRICTED,
    `Depth: ${depth}${range.since ? ', of the whole change' : ''} (${lines.changed} changed lines, ${lines.added} added and ${lines.removed} removed; ${steps.some((s) => s.data) ? 'a step carries Data' : 'no step carries Data'}; light is under ${LIGHT_BELOW_LINES} lines with no Data, deep is over ${DEEP_ABOVE_LINES} lines or with Data, standard is the rest).`,
    `Change: ${range.since ? `since ${range.since}` : `${range.base}...HEAD`} at ${range.head}${repo ? `, in the checkout of ${repo}` : ''}.`,
    `Files of this packet: ${files.join(', ')}.${files.includes('findings.md') ? ' diff.patch holds only the change made after the findings in findings.md.' : ''}`,
    ...(generated.paths.length ? [`Generated: ${generated.paths.length} generated path${generated.paths.length > 1 ? 's' : ''} (${generated.lines.changed} changed lines) ${generated.paths.length > 1 ? 'are' : 'is'} left out of diff.patch and of the depth; review the source they are built from (packet.json lists them).`] : []),
    ...warnings.map((w) => `Warning: ${w}`),
    'Each field below is the first line of the field in the plan; the plan has the rest.',
  ];
  const body = steps.flatMap((s) => {
    const value = (k) => (k === 'Scope' ? (s.scope?.length ? s.scope.join(', ') : s.fields.Scope) : k === 'Check' ? s.check : s.fields[k]);
    return ['', `## Step ${s.id}: ${s.title}`, ...SPEC_FIELDS.filter((k) => value(k)).map((k) => `${k}: ${value(k)}`)];
  });
  return `${[...head, ...body].join('\n')}\n`;
}

function rulesText(rules) {
  const row = (r) => `- ${r.file}${r.title ? `: ${r.title}` : ''} (${r.reason})`;
  return `${[
    '# Rules for this review',
    '',
    'Paths are from the root of the checkout under review. Read the Matched rules. An Unscoped rule declares nothing that can be compared with this change, so it could not be ruled out: read those its title makes relevant.',
    '',
    `## Matched (${rules.matched.length})`,
    ...(rules.matched.length ? rules.matched.map(row) : ['none']),
    '',
    `## Unscoped (${rules.unscoped.length})`,
    ...(rules.unscoped.length ? rules.unscoped.map(row) : ['none']),
    '',
    `Left out: ${rules.leftOut} whose declared paths and tags match nothing in this change; ${rules.inactive} superseded or expired.`,
  ].join('\n')}\n`;
}

// Writes the packet and returns { dir, packet, line }. `project` is the plan's repository root, `cwd` where relative arguments resolve.
// Throws with a one-line message on a refusal; nothing is written before every input is read.
export function reviewPacket({ project, file, ids, base, since, findings, repoDir, out, cwd = project }) {
  const rel = posix(path.relative(project, file));
  const plan = readPlan(file);
  const steps = plan.steps.filter((s) => ids.includes(s.id));
  const missing = ids.find((id) => !steps.some((s) => s.id === id));
  if (missing !== undefined) throw new Error(`no step ${missing} in ${rel}`);
  const repos = [...new Set(steps.map((s) => s.fields?.Repo?.trim() ?? ''))];
  if (repos.length > 1) throw new Error(`steps ${ids.join(', ')} name different repositories (${repos.map((r) => r || 'this project').join(', ')}); one packet reviews one checkout`);
  const repo = repos[0] || null;
  // `--repo-dir` may name a directory inside the checkout: git diffs the whole checkout, so the rules are read from its root too.
  const given = checkDir(project, repo, repoDir, cwd);
  const dir = quiet(given, 'rev-parse', '--show-toplevel') || given;

  if (since && !findings) throw new Error('--since needs --findings <file>: a second-round packet carries the earlier findings');
  if (findings && !since) throw new Error('--findings goes with --since <sha>');
  let findingsText = null;
  if (findings) {
    const from = path.resolve(cwd, findings);
    if (!existsSync(from)) throw new Error(`--findings ${findings}: no such file`);
    findingsText = readFileSync(from, 'utf8');
  }
  const head = quiet(dir, 'rev-parse', 'HEAD');
  if (!head) throw new Error('the checkout has no commit');
  let range;
  let gitRange;
  if (since) {
    const sha = quiet(dir, 'rev-parse', '--verify', '--quiet', `${since}^{commit}`);
    if (!sha) throw new Error(`--since ${since} is not a commit of the checkout`);
    range = { since: sha, head };
    gitRange = [sha, 'HEAD'];
  } else {
    const ref = base ?? defaultBase(dir);
    if (!quiet(dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)) throw new Error(`--base ${ref} is not a commit of the checkout`);
    range = { base: ref, head };
    gitRange = [`${ref}...HEAD`];
  }
  const diff = readDiff(dir, gitRange, generatedRoots(dir));
  const { lines, generated } = diff;
  // An empty diff is a wrong base or work that is not committed far more often than a change of nothing: say so, in every output.
  const warnings = diff.changed.length ? [] : [`the diff is empty (${since ? `since ${range.since.slice(0, 7)}` : `${range.base}...HEAD`}): check the base, and that the work is committed`];
  const data = steps.filter((s) => s.data).map((s) => s.id);
  // A second round is as deep as the whole change, not the fix alone: a small fix of a large change is not a light review.
  // With no base to measure against it is deep, so that the doubt never picks the cheaper model.
  let depthLines = lines.changed;
  if (since) {
    let ref = base;
    try { ref ??= defaultBase(dir); } catch { ref = null; }
    const whole = ref && quiet(dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`) ? readDiff(dir, [`${ref}...HEAD`], generatedRoots(dir)).lines.changed : Infinity;
    depthLines = Math.max(depthLines, whole);
  }
  const depth = reviewDepth(depthLines, data.length > 0);
  const stepTags = steps.map((s) => csv(s.fields?.Tags));
  const tags = [...new Set([...stepTags.flat(), ...steps.map((s) => s.class).filter(Boolean)])].sort();
  const rules = selectRules(dir, { changed: diff.changed, tags, everyStepTagged: stepTags.every((t) => t.length > 0) });

  const files = ['spec.md', 'diff.patch', 'rules.md', ...(findingsText === null ? [] : ['findings.md']), 'packet.json'];
  const packet = {
    plan: rel,
    steps: steps.map((s) => s.id),
    repo,
    range,
    depth,
    lines,
    thresholds: { lightBelowLines: LIGHT_BELOW_LINES, deepAboveLines: DEEP_ABOVE_LINES },
    data,
    tags,
    changed: diff.changed,
    generated: { ...generated, inDiff: false },
    warnings,
    files,
    rules: { matched: rules.matched.map(({ file: f, reason }) => ({ file: f, reason })), unscoped: rules.unscoped.map(({ file: f, reason }) => ({ file: f, reason })), leftOut: rules.leftOut, inactive: rules.inactive },
  };
  const name = `${stemOf(file)}-${packet.steps.join('+')}${since ? `-since-${range.since.slice(0, 7)}` : ''}`;
  const target = out ? path.resolve(cwd, out) : path.join(project, '.go-getter', 'state', 'review-packets', name);
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'spec.md'), specText({ rel, steps, repo, depth, lines, range, files, generated, warnings }));
  writeFileSync(path.join(target, 'diff.patch'), diff.patch);
  writeFileSync(path.join(target, 'rules.md'), rulesText(rules));
  if (findingsText === null) rmSync(path.join(target, 'findings.md'), { force: true });
  else writeFileSync(path.join(target, 'findings.md'), findingsText);
  writeFileSync(path.join(target, 'packet.json'), `${JSON.stringify(packet, null, 2)}\n`);
  const shown = posix(path.relative(cwd, target)) || '.';
  return { dir: target, packet, line: `${shown}: depth ${depth}; ${lines.changed} changed lines; rules: ${rules.matched.length} matched, ${rules.unscoped.length} unscoped${generated.paths.length ? `; ${generated.lines.changed} lines of ${generated.paths.length} generated paths left out` : ''}${warnings.map((w) => `; warning: ${w}`).join('')}` };
}
