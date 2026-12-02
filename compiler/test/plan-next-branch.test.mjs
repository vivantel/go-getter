// Plan step S1 (docs/plans/single-run-flow.md): a run reads the plan from the branch it is on, after merging the default
// branch, or refuses. Before: `plan next --auto` read the working tree of a branch behind origin and listed finished steps as ready.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanGitEnv } from '../src/git-env.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const baseEnv = { ...cleanGitEnv(process.env), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: baseEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const plan = (marker, title = 'First') => `# Plan\n\n### 1.1 ${title} — [${marker}]\nClass: implement · Needs: none · Check: \`true\`\nDone-when: done.\n\n### 1.2 Second — [ ]\nClass: implement · Needs: 1.1 · Check: \`true\`\nDone-when: done.\n`;

// A bare origin whose master has 1.1 not done, a clone on feat/x with a run started on the plan, then the helpers to move master on.
function fixture() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-plan-branch-')));
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const clone = path.join(dir, 'clone');
  const home = path.join(dir, 'home');
  git(dir, 'init', '--bare', '-b', 'master', origin);
  git(dir, 'clone', '-q', origin, seed);
  mkdirSync(path.join(seed, 'docs', 'plans'), { recursive: true });
  writeFileSync(path.join(seed, 'docs', 'plans', 'p.md'), plan(' '));
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'plan');
  git(seed, 'push', '-q', 'origin', 'HEAD:master');
  git(dir, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-qb', 'feat/x');
  git(clone, 'remote', 'set-head', 'origin', 'master');
  const env = { ...baseEnv, GO_GETTER_HOME: home };
  const run = (...args) => spawnSync(process.execPath, [cli, 'plan', ...args], { cwd: clone, env, encoding: 'utf8' });
  const started = run('start', '--auto', 'docs/plans/p.md');
  assert.equal(started.status, 0, started.stderr);
  return {
    dir, clone, run,
    markDoneOnMaster(title) {
      writeFileSync(path.join(seed, 'docs', 'plans', 'p.md'), plan('x', title));
      git(seed, 'commit', '-qam', 'mark 1.1 done');
      git(seed, 'push', '-q', 'origin', 'HEAD:master');
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const next = (f) => f.run('next', '--auto', '--json');

test('a run behind the default branch merges it, then reads the plan: a step done there is not listed', () => {
  const f = fixture();
  try {
    f.markDoneOnMaster();
    const r = next(f);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).step.id, '1.2');
    assert.match(readFileSync(path.join(f.clone, 'docs/plans/p.md'), 'utf8'), /1\.1 First — \[x\]/);
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', 'origin/master', 'HEAD'], { cwd: f.clone, env: baseEnv }).status, 0, 'origin/master is in the branch');
  } finally { f.cleanup(); }
});

test('an up-to-date run changes nothing', () => {
  const f = fixture();
  try {
    const head = git(f.clone, 'rev-parse', 'HEAD');
    const r = next(f);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).step.id, '1.1');
    assert.equal(git(f.clone, 'rev-parse', 'HEAD'), head);
  } finally { f.cleanup(); }
});

test('a dirty tracked file refuses the merge and leaves everything as it was', () => {
  const f = fixture();
  try {
    f.markDoneOnMaster();
    writeFileSync(path.join(f.clone, 'docs/plans/p.md'), `${plan(' ')}\nedited\n`);
    const head = git(f.clone, 'rev-parse', 'HEAD');
    const r = next(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /uncommitted/);
    assert.equal(git(f.clone, 'rev-parse', 'HEAD'), head);
    assert.match(readFileSync(path.join(f.clone, 'docs/plans/p.md'), 'utf8'), /edited/);
  } finally { f.cleanup(); }
});

test('a merge conflict is aborted and refused, naming the file', () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.clone, 'docs/plans/p.md'), plan(' ', 'Primero'));
    git(f.clone, 'commit', '-qam', 'retitle 1.1');
    f.markDoneOnMaster();
    const head = git(f.clone, 'rev-parse', 'HEAD');
    const r = next(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /conflict.*docs\/plans\/p\.md/);
    assert.equal(git(f.clone, 'rev-parse', 'HEAD'), head);
    assert.equal(existsSync(path.join(f.clone, '.git', 'MERGE_HEAD')), false);
    assert.equal(git(f.clone, 'status', '--porcelain', '--untracked-files=no'), '');
  } finally { f.cleanup(); }
});

test('an unreachable remote refuses instead of reading a plan that may be stale', () => {
  const f = fixture();
  try {
    git(f.clone, 'remote', 'set-url', 'origin', path.join(f.dir, 'gone.git'));
    const r = next(f);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /fetch failed/);
  } finally { f.cleanup(); }
});
