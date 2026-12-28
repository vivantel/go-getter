// WP17 review gaps: a warming slot is left alone, and a hung git is asked to stop before it is killed, with any lock it leaves named.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitRaw, isWrite } from '../src/pool/git.mjs';
import { markWarming } from '../src/pool/lease.mjs';
import { withLock } from '../src/pool/lock.mjs';
import { poolFixture } from './helpers/pool-fixture.mjs';

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

// A `git` on the fixture's PATH that runs GIT_HOW instead of git for the subcommand named by GIT_HANG.
function hungGit(how, subcommand = 'switch') {
  const fx = poolFixture();
  const file = path.join(fx.parent, 'bin', 'git');
  writeFileSync(file, `#!/bin/sh\n[ "$1" = "$GIT_HANG" ] && eval "$GIT_HOW"\nexec ${realGit} "$@"\n`);
  chmodSync(file, 0o755);
  const env = { GIT_HANG: subcommand, GIT_HOW: how, GIT_MARK: path.join(fx.parent, 'mark'), GO_GETTER_POOL_GIT_TIMEOUT_MS: '1000' };
  const acquire = () => {
    const started = Date.now();
    const got = fx.run(['pool', 'acquire', '--branch', 'feat/a'], { env });
    assert.equal(got.code, 1);
    assert.match(got.err, new RegExp(`git ${subcommand} timed out after 1s`));
    assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`);
    return got;
  };
  return { fx, env, acquire };
}

test('a read-only git call is not run through the watcher', () => {
  for (const args of [['worktree', 'list', '--porcelain'], ['branch', '--show-current'], ['branch', '--list'], ['bundle', 'verify', 'x'], ['status']]) assert.equal(isWrite(args), false, args.join(' '));
  for (const args of [['worktree', 'add', 'x'], ['worktree', 'move', 'a', 'b'], ['branch', '-D', 'x'], ['bundle', 'create', 'x'], ['switch', 'x'], ['reset', '--hard']]) assert.equal(isWrite(args), true, args.join(' '));
});

test('a failed writing command is reported as the git command, not the watcher', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  assert.throws(() => gitRaw(fx.main, 'switch', 'no-such-branch'), (err) => /^Command failed: git switch no-such-branch\n/.test(err.message) && !err.message.includes('spawn') && /no-such-branch/.test(err.stderr));
});

test('release leaves a warming slot alone, with --force too', (t) => {
  const fx = poolFixture();
  t.after(() => fx.cleanup());
  const dir = fx.freeSlot(1);
  fx.write(dir, 'node_modules/half', 'x');
  fx.git(fx.main, 'commit', '-q', '--allow-empty', '-m', 'chore: later');
  const head = fx.git(dir, 'rev-parse', 'HEAD');
  markWarming(fx.main, 'pool-01');
  for (const args of [[], ['--force']]) {
    const got = fx.pool('release', 'pool-01', ...args);
    assert.equal(got.code, 1, got.out);
    assert.match(got.err, /warming.*(wait|when)/);
  }
  assert.equal(fx.git(dir, 'rev-parse', 'HEAD'), head);
});

test('a hung git is sent SIGTERM first', (t) => {
  const { fx, env, acquire } = hungGit(`trap 'echo term > "$GIT_MARK"; kill $p; exit 1' TERM; sleep 30 >/dev/null 2>&1 & p=$!; wait $p`);
  t.after(() => fx.cleanup());
  fx.freeSlot(1);
  acquire();
  assert.ok(existsSync(env.GIT_MARK), 'git got no SIGTERM');
});

test('a git that ignores SIGTERM is killed, and the index.lock it leaves is named', (t) => {
  const { fx, acquire } = hungGit(`trap '' TERM; touch "$(${realGit} rev-parse --absolute-git-dir)/index.lock"; exec sleep 30`);
  t.after(() => fx.cleanup());
  fx.freeSlot(1);
  assert.match(acquire().err, /remove .*pool-01.*index\.lock/);
});

test('a killed worktree add that left the slot locked names the fix', (t) => {
  const { fx, acquire } = hungGit(`if [ "$2" = add ]; then ${realGit} "$@"; ${realGit} worktree lock "$4"; trap '' TERM; exec sleep 30; fi`, 'worktree');
  t.after(() => fx.cleanup());
  assert.match(acquire().err, /git worktree unlock .*pool-01.*git worktree remove --force/);
});

test('worktree clean says that another reap is running', (t) => {
  const fx = poolFixture({ config: { enabled: true } });
  t.after(() => fx.cleanup());
  withLock(fx.main, () => {
    const got = fx.run(['worktree', 'clean']);
    assert.equal(got.code, 0, got.err);
    assert.match(got.out, /another reap is running/);
  }, { name: 'reap' });
});
