// Is a claimed slot's work finished? Shared by `worktree clean` (squashMerged, prMerged: unchanged behaviour) and `pool reap`
// (decide). Work is never freed on a guess: a pull request closed without merging keeps its slot (`closed-unmerged`), and an open one
// keeps it too (reap frees it after the owner has been gone `pushedFreeSeconds` with nothing unsaved).
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../git-env.mjs';
import { git, tryGit } from './git.mjs';


// A squash merge leaves the branch tip outside the target's history, so ancestry misses it. Collapse the branch into one
// commit on its merge base and ask `git cherry` whether the target already holds an equivalent patch.
export function squashMerged(main, branch, target) {
  const base = tryGit(main, 'merge-base', target, branch);
  if (!base) return false;
  const synthetic = tryGit(main, '-c', 'user.name=go-getter', '-c', 'user.email=go-getter@localhost', 'commit-tree', `${branch}^{tree}`, '-p', base, '-m', 'squash');
  return synthetic !== null && (tryGit(main, 'cherry', target, synthetic) ?? '').startsWith('-');
}

// The branch's pull request was merged with this very tip: a squash merge whose patch `git cherry` cannot match (an edited
// squash, a resolved conflict) and whose remote branch is still there. Needs `gh`; false when it cannot be asked.
export function prMerged(main, branch) {
  try {
    const tip = git(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
    const out = execFileSync('gh', ['pr', 'list', '--head', branch, '--state', 'merged', '--json', 'headRefOid', '--jq', '.[].headRefOid'], { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, env: cleanGitEnv(process.env) });
    return out.split(/\s+/).includes(tip);
  } catch {
    return false;
  }
}

// Is all that `head` holds already in `target`? A merged pull request of `branch` has this very head, or the base has its commits or
// their patch (a squash merge). What `ship`, `pr` and `release` accept as landed. A patch match ignores whitespace, so it counts only
// while `branch` holds `head`: the commits stay whatever the match missed.
export function isLanded(main, branch, head, target) {
  return Boolean(branch && (pullRequests(main, branch) ?? []).some((p) => p.state === 'MERGED' && p.headRefOid === head))
    || tryGit(main, 'merge-base', '--is-ancestor', head, target) !== null
    || Boolean(branch && tryGit(main, 'merge-base', '--is-ancestor', head, `refs/heads/${branch}`) !== null && squashMerged(main, head, target));
}

// Every pull request with this head, any state: [{number, state, headRefOid, mergedAt}], or null when `gh` cannot be asked.
export function pullRequests(main, branch) {
  try {
    const out = execFileSync('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,headRefOid,mergedAt'], { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, env: cleanGitEnv(process.env) });
    return JSON.parse(out || '[]');
  } catch {
    return null;
  }
}

// One query for the whole repository, asked only when a slot needs it. Fewer results than the limit are all there is, so a branch
// absent from them has no pull request. A full page may have cut some off: each claimed branch is then asked on its own. null (cannot
// be asked) for a branch that cannot be accounted for.
const PR_LIMIT = 1000;
export function batchedPrs(main, branches) {
  const max = Number(process.env.GO_GETTER_TEST_MODE === '1' && process.env.GO_GETTER_POOL_PR_LIMIT) || PR_LIMIT;
  const wanted = new Set(branches);
  let all;
  return (cwd, branch) => {
    if (all === undefined) {
      try {
        const out = execFileSync('gh', ['pr', 'list', '--state', 'all', '--limit', String(max), '--json', 'number,state,headRefOid,mergedAt,headRefName'], { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: Infinity, env: cleanGitEnv(process.env) });
        all = JSON.parse(out || '[]');
      } catch {
        all = null;
      }
    }
    if (all === null) return null;
    if (all.length >= max || !wanted.has(branch)) return pullRequests(main, branch);
    return all.filter((p) => p.headRefName === branch);
  };
}

// Is origin a forge `gh` serves? Asked of the configuration only, never the network: github.com, GH_HOST, or a host `gh` holds a
// token for. Both the written URL and the one `insteadOf` rewrites it to count.
function ghServes(main) {
  const urls = [tryGit(main, 'config', '--get', 'remote.origin.url'), tryGit(main, 'remote', 'get-url', 'origin')];
  return urls.some((url) => {
    const host = (/^[a-z+]+:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(url ?? '') ?? /^(?:[^@/]+@)?([^/:]{2,}):/.exec(url ?? ''))?.[1]?.toLowerCase();
    if (!host || url.startsWith('file:')) return false;
    if (['github.com', 'ssh.github.com', process.env.GH_HOST?.toLowerCase()].includes(host) || host.endsWith('.ghe.com')) return true;
    try {
      execFileSync('gh', ['auth', 'token', '--hostname', host], { cwd: main, stdio: 'ignore', timeout: 10000, env: cleanGitEnv(process.env) });
      return true;
    } catch {
      return false;
    }
  });
}

// Did the branch ever get a commit of its own? Read from the reflog's words: a branch created, fast-forwarded or reset holds none.
// Without a reflog nothing says so.
const OWN_COMMIT = /^(commit|cherry-pick|revert|am)\b|^(merge|pull)\b.*: Merge made/;
const hasOwnCommits = (main, branch) => (tryGit(main, 'reflog', 'show', '--format=%gs', `refs/heads/${branch}`) ?? '').split('\n').some((line) => OWN_COMMIT.test(line));

// Decides one claimed slot. `lease` is its lease, `dir` its worktree, `target` the base ref, `now` a Date.
// Returns { merged: true, reason } or { merged: false, keep: 'open-pr' | 'closed-unmerged' | 'unknown-pr' | 'not-merged' | 'session' | 'young' | 'idle', reason }.
export function decide(main, { lease, dir, target, now, graceSeconds, ttlSeconds, prs = pullRequests }) {
  const age = (now - new Date(lease.claimedAt)) / 1000;
  const branch = lease.branch;
  if (!branch) return { merged: false, keep: 'session', reason: 'unnamed session slot' };
  if (!(age >= graceSeconds)) return { merged: false, keep: 'young', reason: `claimed less than ${graceSeconds}s ago` };
  const tip = tryGit(main, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
  const gone = tryGit(main, 'for-each-ref', '--format=%(upstream:track)', `refs/heads/${branch}`) === '[gone]';
  const asked = prs(main, branch);
  // A forge that cannot be asked now may hold an open or closed pull request: nothing is decided without it.
  if (asked === null && ghServes(main)) return { merged: false, keep: 'unknown-pr', reason: 'the pull request could not be read (gh unavailable)' };
  const list = asked ?? [];
  const open = list.find((p) => p.state === 'OPEN');
  if (open) return { merged: false, keep: 'open-pr', reason: `pull request #${open.number} is open` };
  if (list.some((p) => p.state === 'MERGED' && tip && p.headRefOid === tip)) return { merged: true, reason: 'pull request merged' };
  const closed = list.find((p) => p.state === 'CLOSED' && !p.mergedAt);

  if (!tip) {
    // The branch ref is gone: the slot's own HEAD decides.
    const unique = tryGit(dir, 'rev-list', '--count', 'HEAD', '--not', target);
    if (unique === '0') return { merged: true, reason: 'branch ref gone and its commits are in the base' };
    if (tryGit(dir, 'cherry', target, 'HEAD')?.split('\n').filter(Boolean).every((l) => l.startsWith('-'))) return { merged: true, reason: 'branch ref gone and its patches are in the base' };
    return { merged: false, keep: closed ? 'closed-unmerged' : 'not-merged', reason: 'branch ref gone and its commits are not in the base' };
  }
  // A tip in the base proves a merge only of commits the branch made: one left behind, or fast-forwarded, sits there having done nothing.
  const ancestor = tip !== lease.base && tryGit(main, 'merge-base', '--is-ancestor', tip, target) !== null;
  if (tip !== lease.base && !(ancestor && !hasOwnCommits(main, branch))) {
    if (ancestor) return { merged: true, reason: `ancestor of ${target}` };
    if (squashMerged(main, branch, target)) return { merged: true, reason: closed ? `closed pull request #${closed.number}; its patch is in ${target}` : `patch-equivalent to ${target} (squash)` };
    if (closed) return { merged: false, keep: 'closed-unmerged', reason: `pull request #${closed.number} was closed without merging` };
    // A deleted remote branch says the work was merged or abandoned; only the pull request tells which. Without it, keep.
    if (gone && asked === null) return { merged: false, keep: 'unknown-pr', reason: 'remote branch deleted, but the pull request could not be read (gh unavailable)' };
    // Nor does a deleted branch prove anything alone: a merged pull request must hold the local tip.
    if (gone && list.some((p) => p.state === 'MERGED' && tryGit(main, 'merge-base', '--is-ancestor', tip, p.headRefOid) !== null)) return { merged: true, reason: 'remote branch deleted and the merged pull request holds its tip' };
    if (gone) return { merged: false, keep: 'not-merged', reason: `remote branch deleted, but its work is not in ${target}` };
    return { merged: false, keep: 'not-merged', reason: `not merged into ${target}` };
  }
  // No work of its own: nothing to merge; idle slots are reclaimed only after the session TTL.
  // `ageOnly`: age proves no merge, so `reap` keeps such a slot when it holds unsaved work.
  if (age >= ttlSeconds) return { merged: true, ageOnly: true, reason: 'no work since the claim, past the session ttl' };
  return { merged: false, keep: 'idle', reason: 'no work yet; kept until the session ttl' };
}
