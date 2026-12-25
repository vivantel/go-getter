// The authority of a plan approval (decision 0186): a record in the per-user store (the directory the approvals and the run
// record live in, which the hook keeps away from agents), never the `**Approval**:` line, which is only a human-readable note
// in a tracked file an agent could edit. The record is keyed by the repository (its common git directory, so every worktree
// of it shares one approval) and the plan's repository-relative path, and holds, per step, a hash of what the step asks for
// and bounds (algorithm 2: every field of the step but Progress, Result, Issue, Why and Notes; algorithm 1: Do, Done-when, Check and
// Grants), the set of step ids, the approver and the date. A step's marker, Progress and Result lines are not
// hashed, so finishing a step or adding a Result keeps the approval; changing what a step asks for or bounds, adding a step
// or removing one, makes it out of date until a person approves again. A record made under the worktree's own path (before
// the repository key) still approves the plan in that worktree and in its siblings.
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { storeDir } from './secrets/approvals.mjs';
import { parsePlan, repoRoot } from './plan.mjs';
import { cleanGitEnv } from './git-env.mjs';

const VERSION = 1;
export const planApprovalsFile = (env = process.env) => path.join(storeDir(env), 'plan-approvals.json');
const sha = (text) => createHash('sha256').update(text).digest('hex');

function read(env) {
  try {
    const data = JSON.parse(readFileSync(planApprovalsFile(env), 'utf8'));
    return data?.version === VERSION && data.projects && typeof data.projects === 'object' ? data : { version: VERSION, projects: {} };
  } catch {
    return { version: VERSION, projects: {} };
  }
}

function write(data, env) {
  const dir = storeDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = planApprovalsFile(env);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const git = (dir, args) => {
  try { return execFileSync('git', args, { cwd: dir, env: cleanGitEnv(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};

// The record's key: the repository's common git directory, the same from every worktree of it. Outside a repository, the directory.
const repoKey = (dir) => {
  const common = git(dir, ['rev-parse', '--git-common-dir']);
  return common ? realpathSync(path.resolve(dir, common)) : realpathSync(dir);
};

// Where a plan's approval lives: `project` is the repository key it is recorded under, `legacy` the worktree paths of this
// repository that an older version keyed a record by, `rel` the plan's path from the checkout root.
const locate = (file) => {
  const dir = path.dirname(realpathSync(file));
  const root = realpathSync(repoRoot(dir));
  const trees = git(dir, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
  const legacy = [...new Set([root, ...trees])].map((t) => { try { return realpathSync(t); } catch { return t; } });
  return { project: repoKey(dir), legacy, rel: path.relative(root, realpathSync(file)).split(path.sep).join('/') };
};

const STEP_FIELDS_V1 = ['Do', 'Done-when', 'Check'];
// Algorithm 2 hashes every field a step has except what changes as the work goes on (Progress, Result), what the tooling
// writes into the plan (Issue) and commentary (Why, Notes): so Human, Owner, Data, Budget, Scope, Needs and the rest bound the step.
const UNHASHED_V2 = new Set(['Progress', 'Result', 'Issue', 'Why', 'Notes']);
const ALG = 2;

// { <step id>: hash of what the step asks for and bounds }, by algorithm `alg` (1: Do, Done-when, Check, Grants; 2: all fields
// of the step but those above).
export function stepHashes(text, alg = ALG) {
  const out = {};
  for (const s of parsePlan(text).steps) {
    if (alg === 1) {
      // `Grants:` joins the hash only when a step has one, so an approval made before the start sheet stays current.
      out[s.id] = sha(JSON.stringify([...STEP_FIELDS_V1.map((f) => s.fields[f] ?? ''), ...(s.fields.Grants ? [s.fields.Grants] : [])])).slice(0, 16);
    } else {
      const fields = Object.entries(s.fields).filter(([k]) => !UNHASHED_V2.has(k)).sort(([a], [b]) => (a < b ? -1 : 1));
      out[s.id] = sha(JSON.stringify(fields)).slice(0, 16);
    }
  }
  return out;
}

// The id of an approval: the plan path and its step hashes, so the run record names exactly what was approved.
export const approvalId = (rel, hashes) => sha(JSON.stringify([rel, Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : 1))])).slice(0, 12);

// A person's approval of the plan as it is now. Returns { changed, id }.
export function recordApproval(file, { by, now = new Date(), env = process.env, sheet }) {
  const { project, rel } = locate(file);
  const hashes = stepHashes(readFileSync(file, 'utf8'), ALG);
  const id = approvalId(rel, hashes);
  const data = read(env);
  const entries = (data.projects[project] ??= {});
  const same = entries[rel]?.id === id && entries[rel].alg === ALG && (!sheet || JSON.stringify(entries[rel].sheet) === JSON.stringify(sheet));
  if (same) return { changed: false, id, entry: entries[rel] };
  entries[rel] = { id, alg: ALG, steps: Object.keys(hashes), hashes, by, approvedAt: now.toISOString().slice(0, 10), ...(sheet ? { sheet } : {}) };
  write(data, env);
  return { changed: true, id, entry: entries[rel] };
}

// How the plan stands against one stored entry: the steps whose hash differs (a step added since counts), and the steps the
// entry had that the plan no longer has (only an algorithm 2 entry lists them: older ones did not check).
function compare(entry, text) {
  // An entry that cannot be read by a known algorithm, or holds no hashes, approves nothing.
  const h = entry.hashes;
  if (!h || typeof h !== 'object' || !Object.keys(h).length || (entry.alg !== undefined && entry.alg !== 1 && entry.alg !== ALG)) return { changed: [], removed: [], unreadable: true };
  const now = stepHashes(text, entry.alg === ALG ? ALG : 1);
  const changed = Object.keys(now).filter((id) => !Object.hasOwn(h, id) || h[id] !== now[id]);
  const removed = Object.keys(h).filter((id) => !Object.hasOwn(now, id));
  return { changed, removed };
}

// { state: 'approved' | 'none' | 'stale', id?, changed: [step ids], removed: [step ids], entry?, at? } for the plan file
// against the store. The entry under the repository key is the one that counts; only when there is none is a record made
// under a worktree path of this repository read, and the one that approves wins, else the one closest to the plan.  `at` is the key the entry was found under.
export function approvalStatus(file, env = process.env) {
  const { project, legacy, rel } = locate(file);
  const projects = read(env).projects;
  const text = readFileSync(file, 'utf8');
  // The record under the repository key is the one that counts. Records made under a worktree path (before that key existed)
  // are read only while no record exists under it, so a re-approval retires them and they cannot outvote a newer hash.
  // Of several of those, the latest approval is the only one read, so an older and looser one in a sibling cannot approve text
  // a later approval narrowed.
  const own = projects[project]?.[rel];
  const old = legacy.map((k) => [k, projects[k]?.[rel]]).filter(([, e]) => e).sort(([, a], [, b]) => String(b.approvedAt ?? '').localeCompare(String(a.approvedAt ?? '')));
  const tried = own ? [[project, own]] : old.slice(0, 1);
  if (!tried.length) return { state: 'none', changed: [], removed: [] };
  const scored = tried.map(([key, entry]) => ({ key, entry, ...compare(entry, text) }));
  const ok = scored.find((c) => !c.unreadable && !c.changed.length && !c.removed.length);
  if (ok) return { state: 'approved', id: ok.entry.id, entry: ok.entry, changed: [], removed: [], at: ok.key };
  const best = scored.reduce((a, b) => (b.changed.length + b.removed.length < a.changed.length + a.removed.length ? b : a));
  return { state: 'stale', changed: best.changed, removed: best.removed, unreadable: Boolean(best.unreadable), entry: best.entry, at: best.key };
}

// Why this plan may not be started by an agent or worked, or null when a current store entry approves it.
export function approvalRefusal(file, env = process.env) {
  const name = path.basename(file);
  const s = approvalStatus(file, env);
  if (s.state === 'approved') return null;
  if (s.state === 'stale' && s.unreadable) return `the approval record of this plan cannot be read; ask them (go-getter plan approval-question ${name}), or a person runs: ! go-getter plan approve ${name}`;
  if (s.state === 'stale') {
    const parts = [s.changed.length ? `step ${s.changed.join(', ')} changed` : '', s.removed.length ? `step ${s.removed.join(', ')} removed` : ''].filter(Boolean).join(' and ');
    return `approval out of date: ${parts} since the plan was approved on ${s.entry.approvedAt ?? 'an unknown date'}; ask them (go-getter plan approval-question ${name}), or a person runs: ! go-getter plan approve ${name}`;
  }
  return `the plan has no approval recorded by a person (an Approval line in the file is only a note, and a plan approved only that way, such as an old draft, needs approving again); ask them (go-getter plan approval-question ${name}), or a person runs: ! go-getter plan approve ${name}`;
}
