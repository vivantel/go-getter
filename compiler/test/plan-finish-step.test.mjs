// Step 3 of akasha's docs/plans/run-plan-efficiency.md: `plan finish-step <id>` runs the step's Check in the checkout of the step's `Repo`,
// then marks, notes, writes State, commits and pushes the plan in one call; a red Check changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, chmodSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../src/git-env.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) }).trim();
const REL = 'docs/plans/p.md';

const PLAN = `# P — plan

**Status legend**: x

### 1 In the other repo — [ ]
Repo: b
Class: implement · Effort: low · Needs: none · Check: \`test -f only-in-b.txt\`
Do: a.
Done-when: a.

### 2 Red — [ ]
Repo: b
Class: implement · Effort: low · Needs: none · Check: \`seq 1 40 | sed s/^/noise-/; echo boom-at-the-end >&2; exit 1\`
Do: b.
Done-when: b.

### 3 Needs an accept — [ ]
Repo: b
Class: implement · Effort: low · Needs: none · Check: \`true\` · Accept: \`true\`
Do: c.
Done-when: c.

### 4 In the plan's own repo — [ ]
Class: implement · Effort: low · Needs: none · Check: \`test -f ${REL}\`
Do: d.
Done-when: d.

## State
`;

function world() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-finish-')));
  const bare = path.join(base, 'remote.git');
  sh(base, 'init', '-q', '--bare', '-b', 'main', bare);
  const init = (name) => {
    const dir = path.join(base, name);
    sh(base, 'init', '-q', '-b', 'main', dir);
    sh(dir, 'config', 'user.name', 'Owner');
    sh(dir, 'config', 'user.email', 'owner@example.test');
    return dir;
  };
  const a = init('a');
  mkdirSync(path.join(a, 'docs/plans'), { recursive: true });
  writeFileSync(path.join(a, REL), PLAN);
  sh(a, 'add', '-A');
  sh(a, 'commit', '-q', '-m', 'docs: seed');
  sh(a, 'remote', 'add', 'origin', bare);
  sh(a, 'push', '-q', 'origin', 'main');
  sh(a, 'switch', '-q', '-c', 'docs/work');
  const b = init('b');
  writeFileSync(path.join(b, 'only-in-b.txt'), 'b\n');
  sh(b, 'add', '-A');
  sh(b, 'commit', '-q', '-m', 'feat: seed');
  const env = { ...cleanGitEnv(process.env), GO_GETTER_HOME: path.join(base, 'home') };
  return {
    a, b, bare, init,
    cliIn: (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' }),
    plan: () => readFileSync(path.join(a, REL), 'utf8'),
    cli: (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: a, env, encoding: 'utf8' }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const untouched = (w, head) => {
  assert.equal(w.plan(), PLAN, 'the plan file is as it was');
  assert.equal(sh(w.a, 'rev-parse', 'HEAD'), head, 'no commit was made');
  assert.equal(sh(w.a, 'status', '--porcelain', '--', 'docs'), '', 'the plan is not modified');
  assert.throws(() => sh(w.bare, 'rev-parse', '--verify', '--quiet', 'refs/heads/docs/work'), 'nothing was pushed');
};

test('a green Check in the Repo checkout marks, notes, writes State, commits and pushes, in one line', () => {
  const w = world();
  try {
    const sha = sh(w.b, 'rev-parse', '--short', 'HEAD');
    const before = sh(w.a, 'rev-parse', 'HEAD');
    const r = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1, `one line, got: ${r.stdout}`);
    assert.match(r.stdout, new RegExp(`^1: .*${sha}`));
    const text = w.plan();
    assert.match(text, /### 1 In the other repo — \[x\]/);
    const today = new Date().toISOString().slice(0, 10);
    const own = text.slice(text.indexOf('### 1 '), text.indexOf('### 2 '));
    assert.match(own, new RegExp(`\\nDone-when: a\\.\\nProgress: ${today} .*\\b${sha}\\b.*\\n\\n$`), 'a dated Progress line with the commit, under the step');
    assert.match(text, /go-getter:state:begin[\s\S]*- Done: 1\n[\s\S]*go-getter:state:end/);
    assert.equal(sh(w.a, 'rev-list', '--count', `${before}..HEAD`), '1', 'one commit');
    assert.equal(sh(w.a, 'show', '--name-only', '--format=', 'HEAD'), REL, 'of the plan file only');
    assert.match(sh(w.a, 'log', '-1', '--format=%s'), /^docs\(plans\): .*\b1\b/);
    assert.equal(sh(w.a, 'status', '--porcelain', '--', 'docs'), '');
    assert.equal(sh(w.bare, 'rev-parse', 'refs/heads/docs/work'), sh(w.a, 'rev-parse', 'HEAD'), 'pushed to the remote');
    assert.equal(sh(w.b, 'status', '--porcelain'), '', 'the Repo checkout is left clean');
  } finally {
    w.cleanup();
  }
});

test('--no-push commits and pushes nothing', () => {
  const w = world();
  try {
    const before = sh(w.a, 'rev-parse', 'HEAD');
    const r = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b, '--no-push');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.equal(sh(w.a, 'rev-list', '--count', `${before}..HEAD`), '1');
    assert.throws(() => sh(w.bare, 'rev-parse', '--verify', '--quiet', 'refs/heads/docs/work'));
  } finally {
    w.cleanup();
  }
});

test('the Check runs in the Repo checkout, not in the plan repo; another repo with no --repo-dir is refused by name', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const r = w.cli('plan', 'finish-step', '1', REL);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Repo: b/);
    assert.match(r.stderr, /--repo-dir/);
    untouched(w, head);
    // the plan's own repo is the default when Repo is absent, and there the Check of step 1 would be red
    const own = w.cli('plan', 'finish-step', '4', REL, '--no-push');
    assert.equal(own.status, 0, own.stderr);
    assert.match(w.plan(), /### 4 In the plan's own repo — \[x\]/);
    const wrong = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.a, '--no-push');
    assert.equal(wrong.status, 1, 'the same Check is red in the plan repo');
    assert.match(w.plan(), /### 1 In the other repo — \[ \]/);
  } finally {
    w.cleanup();
  }
});

test('a red Check prints the bounded failing tail, leaves marker, plan and git untouched, exits 1', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const r = w.cli('plan', 'finish-step', '2', REL, '--repo-dir', w.b);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /boom-at-the-end/);
    assert.match(r.stderr, /noise-40/);
    assert.doesNotMatch(r.stderr, /noise-10\b/, 'only the tail');
    assert.ok(r.stderr.trim().split('\n').length <= 22, 'bounded');
    untouched(w, head);
  } finally {
    w.cleanup();
  }
});

test('a step whose Accept has not passed is refused, as plan done refuses it', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const r = w.cli('plan', 'finish-step', '3', REL, '--repo-dir', w.b);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Accept .*has not passed/);
    const done = w.cli('plan', 'done', '3', REL);
    assert.match(done.stderr, /Accept .*has not passed/);
    untouched(w, head);
  } finally {
    w.cleanup();
  }
});

test('bad arguments print the usage and exit 2', () => {
  const w = world();
  try {
    assert.equal(w.cli('plan', 'finish-step').status, 2);
    assert.equal(w.cli('plan', 'finish-step', '1', REL, '--repo-dir').status, 2);
    assert.equal(w.cli('plan', 'finish-step', '1', REL, '--nope').status, 2);
  } finally {
    w.cleanup();
  }
});

// Review round 1 of the step: the plan's own repository decides, a second call finishes a half-done one, and the Check is credited
// only to a commit of the step's Repo that holds the work.
const AGAIN = /go-getter plan finish-step 1 docs\/plans\/p\.md/;

test('called from another repository, the Accept gate and the commit are still those of the plan\'s repository', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const file = path.join(w.a, REL);
    const r = w.cliIn(w.b, 'plan', 'finish-step', '3', file, '--repo-dir', '.');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /Accept .*has not passed/);
    untouched(w, head);
    const done = w.cliIn(w.b, 'plan', 'done', '3', file);
    assert.equal(done.status, 1, done.stdout);
    assert.match(done.stderr, /Accept .*has not passed/);
    untouched(w, head);
    const ok = w.cliIn(w.b, 'plan', 'finish-step', '1', file, '--repo-dir', '.');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\[x\] in docs\/plans\/p\.md, committed/);
    assert.equal(sh(w.a, 'show', '--name-only', '--format=', 'HEAD'), REL);
    assert.equal(sh(w.bare, 'rev-parse', 'refs/heads/docs/work'), sh(w.a, 'rev-parse', 'HEAD'));
    assert.equal(sh(w.b, 'status', '--porcelain'), '');
  } finally {
    w.cleanup();
  }
});

test('a second call after a failed push pushes, and says so; a third has nothing to do', () => {
  const w = world();
  try {
    sh(w.a, 'remote', 'set-url', 'origin', path.join(w.a, '..', 'gone.git'));
    const first = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b);
    assert.equal(first.status, 1);
    assert.match(first.stderr, /push failed/);
    assert.match(first.stderr, AGAIN, 'the error names the command that finishes it');
    sh(w.a, 'remote', 'set-url', 'origin', w.bare);
    const second = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /^1: already \[x\].*unpushed: pushed$/m);
    assert.equal(sh(w.bare, 'rev-parse', 'refs/heads/docs/work'), sh(w.a, 'rev-parse', 'HEAD'), 'the second call pushed');
    const third = w.cli('plan', 'finish-step', '1', REL);
    assert.equal(third.status, 0);
    assert.equal(third.stdout.trim(), '1: already done');
  } finally {
    w.cleanup();
  }
});

test('a second call after a failed commit commits and pushes the plan, and says so', () => {
  const w = world();
  try {
    const before = sh(w.a, 'rev-parse', 'HEAD');
    const hook = path.join(w.a, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho refused-by-the-hook >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const first = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b);
    assert.equal(first.status, 1);
    assert.match(first.stderr, /commit failed/);
    assert.match(first.stderr, AGAIN);
    assert.match(w.plan(), /### 1 In the other repo — \[x\]/);
    rmSync(hook);
    const second = w.cli('plan', 'finish-step', '1', REL);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /^1: already \[x\].*uncommitted: committed [0-9a-f]+, pushed$/m);
    assert.equal(sh(w.a, 'rev-list', '--count', `${before}..HEAD`), '1');
    assert.equal(sh(w.a, 'status', '--porcelain', '--', 'docs'), '');
    assert.equal(sh(w.bare, 'rev-parse', 'refs/heads/docs/work'), sh(w.a, 'rev-parse', 'HEAD'));
  } finally {
    w.cleanup();
  }
});

test('on the default branch it refuses before the Check and writes nothing', () => {
  const w = world();
  try {
    sh(w.a, 'switch', '-q', 'main');
    const head = sh(w.a, 'rev-parse', 'HEAD');
    for (const extra of [[], ['--no-push']]) {
      const r = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b, ...extra);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /default branch \(main\)/);
      assert.match(r.stderr, /git switch -c/, 'the refusal names the fix');
      assert.equal(w.plan(), PLAN);
      assert.equal(sh(w.a, 'rev-parse', 'HEAD'), head);
      assert.equal(sh(w.bare, 'rev-parse', 'refs/heads/main'), head, 'nothing reached the default branch of the remote');
    }
  } finally {
    w.cleanup();
  }
});

test('a --repo-dir that is not a checkout of the step\'s Repo is refused even with a green Check', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const c = w.init('c');
    writeFileSync(path.join(c, 'only-in-b.txt'), 'c\n');
    sh(c, 'add', '-A');
    sh(c, 'commit', '-q', '-m', 'feat: seed');
    const r = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', c);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /not of the step's Repo: b/);
    untouched(w, head);
    const none = w.cli('plan', 'finish-step', '4', REL, '--repo-dir', w.b);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /names no Repo/);
    untouched(w, head);
  } finally {
    w.cleanup();
  }
});

test('uncommitted changes in the Repo checkout are refused before the Check; untracked paths are named in the Progress line', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    appendFileSync(path.join(w.b, 'only-in-b.txt'), 'not committed\n');
    const r = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /1 uncommitted change \(only-in-b\.txt\)/);
    untouched(w, head);
    sh(w.b, 'checkout', '-q', '--', 'only-in-b.txt');
    writeFileSync(path.join(w.b, 'new.txt'), 'n\n');
    const ok = w.cli('plan', 'finish-step', '1', REL, '--repo-dir', w.b, '--no-push');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(w.plan(), /\nProgress: .* with 1 untracked path outside the commit; Check passed\.\n/);
  } finally {
    w.cleanup();
  }
});

test('a step with no Repo takes a linked worktree of the plan\'s repository as --repo-dir; another repository is still refused', async () => {
  const { checkDir } = await import('../src/runs/finish.mjs');
  const w = world();
  try {
    const slot = path.join(path.dirname(w.a), 'slot');
    sh(w.a, 'worktree', 'add', '-q', '-b', 'feat/slot', slot);
    assert.equal(checkDir(w.a, undefined, slot), slot, 'a worktree of the same repository');
    assert.throws(() => checkDir(w.a, undefined, w.b), /not a checkout of the plan's repository/);
    const sha = sh(slot, 'rev-parse', '--short', 'HEAD');
    const r = w.cli('plan', 'finish-step', '4', REL, '--repo-dir', slot);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^4: check passed .*${sha}`));
    const other = w.cli('plan', 'review-packet', '4', REL, '--repo-dir', w.b);
    assert.equal(other.status, 1, other.stdout);
    assert.match(other.stderr, /not a checkout of the plan's repository/);
  } finally {
    w.cleanup();
  }
});

test('a dirty [x] with no Progress line of finish-step is not committed, and the message says what is missing', () => {
  const w = world();
  try {
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const marked = PLAN.replace('### 4 In the plan\'s own repo — [ ]', '### 4 In the plan\'s own repo — [x]');
    writeFileSync(path.join(w.a, REL), marked);
    const r = w.cli('plan', 'finish-step', '4', REL);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /no Progress line of finish-step/);
    assert.match(r.stderr, /nothing is committed/);
    assert.equal(w.plan(), marked, 'the plan file is left as it was');
    assert.equal(sh(w.a, 'rev-parse', 'HEAD'), head, 'no commit');
  } finally {
    w.cleanup();
  }
});

test('the command to run again is printed as it was called: the plan from the caller\'s directory, --repo-dir and --no-push', () => {
  const w = world();
  try {
    const hook = path.join(w.a, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    const r = w.cliIn(w.b, 'plan', 'finish-step', '1', path.join(w.a, REL), '--repo-dir', '.', '--no-push');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /commit failed/);
    assert.ok(r.stderr.includes('go-getter plan finish-step 1 ../a/docs/plans/p.md --repo-dir . --no-push'), r.stderr);
  } finally {
    w.cleanup();
  }
});

test('a step finished once, reopened and marked [x] by hand is not committed on the Progress line of the earlier finish', () => {
  const w = world();
  try {
    const first = w.cli('plan', 'finish-step', '4', REL);
    assert.equal(first.status, 0, first.stderr);
    assert.match(w.plan(), /Done-when: d\.\nProgress: .*; Check passed\.\n/);
    writeFileSync(path.join(w.a, REL), w.plan().replace('### 4 In the plan\'s own repo — [x]', '### 4 In the plan\'s own repo — [ ]'));
    sh(w.a, 'commit', '-q', '-am', 'docs(plans): step 4 reopened');
    const head = sh(w.a, 'rev-parse', 'HEAD');
    const marked = w.plan().replace('### 4 In the plan\'s own repo — [ ]', '### 4 In the plan\'s own repo — [x]');
    writeFileSync(path.join(w.a, REL), marked);
    const r = w.cli('plan', 'finish-step', '4', REL);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /no Progress line of finish-step that the last commit lacks/);
    assert.match(r.stderr, /nothing is committed/);
    assert.equal(w.plan(), marked, 'the plan file is left as it was');
    assert.equal(sh(w.a, 'rev-parse', 'HEAD'), head, 'no commit');
    // Reopened and run again, the Check runs and a second Progress line is its record.
    writeFileSync(path.join(w.a, REL), marked.replace('### 4 In the plan\'s own repo — [x]', '### 4 In the plan\'s own repo — [ ]'));
    const again = w.cli('plan', 'finish-step', '4', REL);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(w.plan().match(/; Check passed\.$/gm).length, 2);
  } finally {
    w.cleanup();
  }
});

test('a path with a space is quoted in the command to run again', () => {
  const w = world();
  try {
    const hook = path.join(w.a, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    sh(w.b, 'worktree', 'add', '-q', '--detach', path.join(path.dirname(w.b), 'b wt'));
    const r = w.cliIn(w.b, 'plan', 'finish-step', '1', path.join(w.a, REL), '--repo-dir', '../b wt', '--no-push');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /commit failed/);
    assert.ok(r.stderr.includes("go-getter plan finish-step 1 ../a/docs/plans/p.md --repo-dir '../b wt' --no-push"), r.stderr);
  } finally {
    w.cleanup();
  }
});

test('a failed State write prints the command as it was called, with the plan from the caller\'s directory, --repo-dir and --no-push', () => {
  const w = world();
  try {
    // An earlier call left [x] and its Progress line; the State section cannot be written now (the plan file is read-only).
    writeFileSync(path.join(w.a, REL), PLAN.replace('### 4 In the plan\'s own repo — [ ]', '### 4 In the plan\'s own repo — [x]').replace('Done-when: d.\n', 'Done-when: d.\nProgress: 2026-01-01 done at a abc1234; Check passed.\n'));
    chmodSync(path.join(w.a, REL), 0o444);
    const r = w.cliIn(w.b, 'plan', 'finish-step', '4', path.join(w.a, REL), '--repo-dir', '.', '--no-push');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /State section is not/);
    assert.ok(r.stderr.includes('go-getter plan finish-step 4 ../a/docs/plans/p.md --repo-dir . --no-push'), r.stderr);
  } finally {
    w.cleanup();
  }
});
