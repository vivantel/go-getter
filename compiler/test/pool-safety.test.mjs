// WP13 of the worktree-pool plan: the pool never destroys work.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { poolFixture } from './helpers/pool-fixture.mjs';

let fx;
afterEach(() => fx?.cleanup());
delete process.env.GO_GETTER_SESSION;
const HOUR = 3600e3;
const at = (ms) => ({ GO_GETTER_CLOCK_OFFSET_MS: String(ms) });
const ok = (r) => { assert.equal(r.code, 0, r.err); return r; };
const reap = (env = at(5 * HOUR)) => ok(fx.run(['pool', 'reap', '--sync', '--json'], { env })).json();
function claimed(n, branch, extra = {}) {
  const dir = fx.freeSlot(n);
  fx.git(dir, 'switch', '-qc', branch);
  fx.commit(dir, `${branch.replace('/', '-')}.txt`, `${branch}\n`, `feat: ${branch}`);
  fx.git(dir, 'push', '-q', 'origin', branch);
  fx.writeLease(n, { branch, ...extra });
  return dir;
}
const backups = () => path.join(fx.main, '.go-getter', 'pool', 'backup');
const saved = (n) => path.join(backups(), readdirSync(backups()).find((d) => d.startsWith(`pool-0${n}-`)));
const fresh = () => ({ claimedAt: new Date().toISOString() });

test('adopt claims a pool slot directory and neither resets it nor deletes its branch', () => {
  fx = poolFixture();
  const dir = fx.freeSlot(1);
  fx.git(dir, 'switch', '-qc', 'feat/other-tool');
  const r = ok(fx.pool('adopt', 'pool-01'));
  assert.match(r.out, /adopted pool-01/);
  assert.equal(fx.git(dir, 'branch', '--show-current'), 'feat/other-tool');
  assert.equal(fx.readLease(1).branch, 'feat/other-tool');
});

test('a backup saves files with non-ASCII names', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/names');
  fx.write(dir, 'résumé.txt', 'keep me\n');
  ok(fx.pool('release', 'pool-01', '--backup'));
  assert.equal(readFileSync(path.join(saved(1), 'files', 'résumé.txt'), 'utf8'), 'keep me\n');
});

test('a backup writes the patch untrimmed, so it still applies', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/blank-tail');
  fx.commit(dir, 'tail.txt', 'a\n \n', 'feat: tail');
  fx.write(dir, 'tail.txt', 'b\n \n');
  ok(fx.pool('release', 'pool-01', '--backup'));
  fx.git(dir, 'checkout', '-q', 'feat/blank-tail');
  fx.git(dir, 'apply', '--check', path.join(saved(1), 'work.patch'));
});

// A name that is not valid UTF-8 is listed by `status` but cannot be found again by its decoded name, so it cannot be copied.
test('a free fails when something could not be saved', { skip: process.platform !== 'linux' }, () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/unsavable');
  const file = Buffer.concat([Buffer.from(`${dir}/bad-`), Buffer.from([0xff])]);
  writeFileSync(file, 'unsaved\n');
  const r = fx.pool('release', 'pool-01', '--backup');
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.err, /could not be saved/);
  assert.ok(fx.readLease(1));
  assert.ok(existsSync(file));
});

test('a backup patch is not rewritten by a textconv filter, so it still applies', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/textconv');
  fx.git(fx.main, 'config', 'diff.upper.textconv', 'tr a-z A-Z <');
  fx.commit(dir, '.gitattributes', '*.txt diff=upper\n', 'chore: attributes');
  fx.write(dir, 'feat-textconv.txt', 'changed\n');
  ok(fx.pool('release', 'pool-01', '--backup'));
  fx.git(dir, 'checkout', '-q', 'feat/textconv');
  fx.git(dir, 'apply', '--check', path.join(saved(1), 'work.patch'));
});

test('a bisect from detached local commits saves them', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/bisected');
  fx.git(dir, 'checkout', '-q', '--detach');
  const good = fx.git(dir, 'rev-parse', 'HEAD');
  fx.commit(dir, 'one.txt', '1\n');
  const tip = fx.commit(dir, 'two.txt', '2\n');
  fx.git(dir, 'bisect', 'start', tip, good);
  ok(fx.pool('release', 'pool-01', '--backup'));
  assert.match(fx.git(fx.main, 'bundle', 'list-heads', path.join(saved(1), 'commits.bundle')), new RegExp(tip));
});

test('a patch too large for a pipe buffer is saved, not dropped', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/large');
  fx.write(dir, 'feat-large.txt', 'line\n'.repeat(400000));
  ok(fx.pool('release', 'pool-01', '--backup'));
  assert.ok(existsSync(path.join(saved(1), 'work.patch')));
});

test('reap bundles the lease branch commits before deleting it, also when HEAD has left the branch', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/left');
  fx.squashOntoBase('feat/left');
  fx.git(fx.main, 'push', '-q', 'origin', '--delete', 'feat/left');
  fx.git(dir, 'checkout', '-q', '--detach', 'origin/main');
  const r = reap()[0];
  assert.equal(r.action, 'freed');
  assert.equal(r.saved?.commits, 1);
  assert.match(fx.git(fx.main, 'bundle', 'list-heads', path.join(r.backup, 'commits.bundle')), /feat\/left/);
});

for (const [op, start] of [
  ['merge', (dir) => fx.git(dir, 'merge', '--no-commit', '--no-ff', '-s', 'ours', 'origin/main')],
  ['rebase', (dir) => assert.throws(() => fx.git(dir, 'rebase', '--exec', 'false', 'HEAD~1'))],
  ['cherry-pick', (dir) => assert.throws(() => fx.git(dir, 'cherry-pick', 'origin/main'))],
  ['bisect', (dir) => fx.git(dir, 'bisect', 'start')],
  ['am', (dir) => assert.throws(() => fx.git(dir, 'am', fx.git(fx.main, 'format-patch', '-1', '-o', fx.parent)))],
  ['revert', (dir) => {
    fx.commit(dir, 'back.txt', '1\n');
    fx.commit(dir, 'back.txt', '2\n');
    assert.throws(() => fx.git(dir, 'revert', '--no-edit', 'HEAD~1'));
  }],
]) {
  test(`a slot with a ${op} in progress holds unsaved work; a forced free saves it and quits it`, () => {
    fx = poolFixture();
    const dir = claimed(1, 'feat/op');
    fx.commit(fx.main, 'feat-op.txt', 'theirs\n', 'feat: conflicting');
    fx.git(fx.main, 'push', '-q', 'origin', 'main');
    start(dir);
    const refused = fx.pool('release', 'pool-01');
    assert.notEqual(refused.code, 0, refused.out);
    assert.match(refused.err, new RegExp(`${op} in progress`));
    ok(fx.pool('release', 'pool-01', '--backup'));
    assert.ok(readdirSync(path.join(saved(1), 'operation')).length);
    const gitDir = fx.git(dir, 'rev-parse', '--absolute-git-dir');
    for (const f of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']) assert.equal(existsSync(path.join(gitDir, f)), false, f);
    assert.equal(fx.git(dir, 'status', '--porcelain'), '');
  });
}

// `releaseWorktree` is what `ship` and `pr` call after a confirmed merge.
function shipRelease(dir) {
  const mod = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'worktree.mjs')).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { releaseWorktree } from ${JSON.stringify(mod)}; console.log(JSON.stringify(releaseWorktree(process.cwd())));`], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(fx.parent, 'bin')}${path.delimiter}${process.env.PATH}`, GH_FAKE_STATE: path.join(fx.parent, 'gh-state.json'), GO_GETTER_TEST_MODE: '1', GO_GETTER_POOL_CONFIG: JSON.stringify({ size: 3, base: 'main' }) },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function mergedPr(branch, dir) {
  const head = fx.git(dir, 'rev-parse', 'HEAD');
  fx.squashOntoBase(branch);
  fx.git(fx.main, 'push', '-q', 'origin', '--delete', branch);
  fx.setPrs([{ number: 4, head: branch, state: 'MERGED', headRefOid: head, mergedAt: '2026-12-01T00:00:00Z' }]);
}

test('ship frees the slot after a squash merge with the remote branch deleted', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/shipped', fresh());
  mergedPr('feat/shipped', dir);
  assert.equal(shipRelease(dir).released, true);
  assert.equal(fx.readLease(1), null);
});

test('ship keeps a slot with a commit made after the merged head', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/more', fresh());
  mergedPr('feat/more', dir);
  fx.commit(dir, 'after.txt', 'after\n', 'feat: after the merge');
  const r = shipRelease(dir);
  assert.equal(r.released, false);
  assert.match(r.reason, /not in the merged pull request/);
  assert.ok(fx.readLease(1));
});

test('reap frees no slot whose owner is alive, by age or by merge', () => {
  fx = poolFixture();
  const merged = claimed(1, 'feat/merged-live', { heartbeatAt: new Date().toISOString() });
  fx.git(merged, 'push', '-q', 'origin', 'HEAD:main');
  fx.write(merged, 'wip.txt', 'unsaved\n');
  const idle = fx.freeSlot(2);
  fx.git(idle, 'switch', '-qc', 'feat/idle-live');
  fx.writeLease(2, { branch: 'feat/idle-live', claimedAt: new Date(Date.now() - 30 * HOUR).toISOString(), heartbeatAt: new Date().toISOString() });
  assert.deepEqual(reap({}).map((r) => [r.action, r.keep]), [['keep', 'live-owner'], ['keep', 'live-owner']]);
  assert.ok(existsSync(path.join(merged, 'wip.txt')));
});

test('a branch at its creation commit waits for the session ttl even when its owner has lapsed', () => {
  fx = poolFixture();
  const dir = fx.freeSlot(1);
  fx.git(dir, 'switch', '-qc', 'feat/quiet');
  fx.writeLease(1, { branch: 'feat/quiet', claimedAt: new Date().toISOString() });
  assert.deepEqual(reap().map((r) => [r.action, r.keep]), [['keep', 'idle']]);
  assert.ok(fx.readLease(1));
  assert.equal(reap(at(13 * HOUR))[0].action, 'freed');
});

test('age alone never frees a slot with unsaved work', () => {
  fx = poolFixture();
  const dir = fx.freeSlot(1);
  fx.git(dir, 'switch', '-qc', 'feat/idle-dirty');
  fx.writeLease(1, { branch: 'feat/idle-dirty', claimedAt: new Date(Date.now() - 30 * HOUR).toISOString() });
  fx.write(dir, 'wip.txt', 'unsaved\n');
  const dry = ok(fx.run(['pool', 'reap', '--sync', '--dry-run', '--json'], { env: at(5 * HOUR) })).json();
  assert.equal(dry[0].action, 'keep');
  assert.equal(reap()[0].action, 'keep');
  assert.ok(existsSync(path.join(dir, 'wip.txt')));
  assert.ok(fx.readLease(1));
});

test('a deleted remote branch counts only with its patch in the base or a merged pull request holding the tip', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/deleted');
  fx.git(dir, 'branch', '--set-upstream-to=origin/feat/deleted');
  const tip = fx.git(dir, 'rev-parse', 'HEAD');
  fx.git(fx.main, 'push', '-q', 'origin', '--delete', 'feat/deleted');
  assert.equal(reap()[0].action, 'keep');
  const later = fx.git(dir, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'fix: review');
  fx.setPrs([{ number: 5, head: 'feat/deleted', state: 'MERGED', headRefOid: later, mergedAt: '2026-12-01T00:00:00Z' }]);
  assert.equal(reap()[0].action, 'freed');
});

// The pre-tool hook, as a host calls it for every tool call.
const call = (session, tool_name, tool_input, cwd, ms) => ok(fx.run(['hook', 'pre-tool', '--host', 'claude-code', '--project', fx.main], { cwd, env: at(ms), input: JSON.stringify({ session_id: session, tool_name, tool_input, cwd }) }));
// Two hours of edits and test runs, one call every 20 minutes, then a reap.
function worksFor2Hours(tool) {
  for (let ms = 0; ms <= 2 * HOUR; ms += HOUR / 3) tool(ms);
  return reap(at(2 * HOUR + 60e3));
}

test('a `worktree new` slot stays through 2 hours of edits and tests from a session started in the main checkout', () => {
  fx = poolFixture();
  ok(fx.run(['worktree', 'new', 'task'], { env: { GO_GETTER_SESSION: 's-new' } }));
  assert.equal(fx.readLease(1).session, 's-new');
  const r = worksFor2Hours((ms) => call('s-new', 'Bash', { command: 'npm test' }, fx.main, ms));
  assert.equal(r[0].action, 'keep'); // a lapsed owner's pushed, clean slot would be freed
  assert.ok(fx.readLease(1));
});

test('a plan run slot is kept alive by the calls made in it, under a session id of their own', () => {
  fx = poolFixture();
  ok(fx.pool('acquire', '--session', 'drive-plan-1'));
  const dir = fx.slot(1);
  worksFor2Hours((ms) => call('worker-session', 'Edit', { file_path: path.join(dir, 'README.md') }, fx.main, ms));
  assert.ok(Date.parse(fx.readLease(1).heartbeatAt ?? 0) >= Date.now() + HOUR, 'the slot was beaten');
  assert.equal(fx.readLease(1).session, 'drive-plan-1');
});

test('a session started in the main checkout keeps a slot it reaches by cd or file path, and records itself', () => {
  fx = poolFixture();
  const one = claimed(1, 'feat/by-cd');
  const two = claimed(2, 'feat/by-path');
  const r = worksFor2Hours((ms) => {
    call('s-main', 'Bash', { command: `cd ${one} && npm test` }, fx.main, ms);
    call('s-main', 'Write', { file_path: path.join(two, 'new.txt'), content: 'x' }, fx.main, ms);
  });
  assert.deepEqual(r.map((x) => x.action), ['keep', 'keep']); // a lapsed owner's pushed, clean slot would be freed
  assert.equal(fx.readLease(1).session, 's-main');
  assert.equal(fx.readLease(2).session, 's-main');
});

test('a session recorded from a tool call does not own the slot: its end frees nothing', () => {
  fx = poolFixture();
  const dir = claimed(1, 'feat/owned');
  call('bystander', 'Bash', { command: `git -C ${dir} log` }, fx.main, 0);
  assert.equal(fx.readLease(1).session, 'bystander');
  ok(fx.pool('end-session', 'bystander'));
  assert.ok(fx.readLease(1), 'the slot is still claimed');
  assert.equal(fx.readLease(1).ended, undefined);
  const got = ok(fx.pool('acquire', '--session', 'bystander', '--json')).json();
  assert.notEqual(got.slot, 'pool-01');
});

test('adopt and --session record the caller session', () => {
  fx = poolFixture();
  const dir = fx.freeSlot(1);
  fx.commit(dir, 'w.txt', 'w\n', 'feat: w');
  ok(fx.run(['pool', 'adopt', 'pool-01', '--branch', 'feat/w'], { env: { GO_GETTER_SESSION: 's-env' } }));
  assert.equal(fx.readLease(1).session, 's-env');
  ok(fx.run(['worktree', 'new', 'flagged', '--session', 's-flag']));
  assert.equal(fx.readLease(2).session, 's-flag');
});
