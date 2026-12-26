import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, readlinkSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { planApply, writeApply, diffApply, upsert, withSection, ciWorkflow, cliDir } from '../src/apply.mjs';
import { evaluatePreTool, respond, candidatePaths } from '../src/hook.mjs';
import { runTier3 } from '../src/enforce.mjs';
import { HOSTS } from '../src/capabilities.mjs';
import { globToRegExp, matchesAny } from '../src/glob.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { version } = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const cli = path.join(repoRoot, 'compiler/bin/go-getter.mjs');

function guardrail(id, enforcement, body = 'Do it.') {
  const lines = enforcement.map((e) => `    - tier: ${e.tier}\n      check: "${e.check}"\n      run: "${e.run}"`).join('\n');
  return `---\nid: ${id}\ntitle: ${id} title\nstatus: active\ndate: 2026-10-05\ntags: [guardrail]\ngoverned-by: 0001-x\ngrounded-in: [0001-x]\nderivation-note: x\ngo-getter:\n  enforcement:\n${lines}\n---\n\n## Guardrail\n\n${body}\n`;
}

function project({ tier2 = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-apply-'));
  mkdirSync(path.join(dir, 'docs/guardrails'), { recursive: true });
  writeFileSync(path.join(dir, 'AGENTS.md'), '# Project\n\nHand-written intro.\n');
  writeFileSync(path.join(dir, 'docs/guardrails/agents-cap.md'), guardrail('agents-cap', [{ tier: 3, check: 'cap', run: 'builtin:file-max-lines path=AGENTS.md max=60' }]));
  if (tier2) writeFileSync(path.join(dir, 'docs/guardrails/no-env.md'), guardrail('no-env', [{ tier: 2, check: 'env blocked', run: 'builtin:deny-path paths=.env,secrets/**' }]));
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify({ model: 'x', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'user-hook.sh' }] }] } }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

test('glob matching follows gitignore conventions', () => {
  assert.ok(matchesAny('config/.env', ['.env']));
  assert.ok(matchesAny('secrets/a/b.json', ['secrets/**']));
  assert.ok(!matchesAny('src/secrets.js', ['secrets/**']));
  assert.ok(matchesAny('certs/server.key', ['*.key']));
  assert.ok(globToRegExp('secrets/').test('secrets/x'));
});

test('apply for all hosts installs hooks, keeps user settings and is idempotent', () => {
  const dir = project();
  const plan = planApply(dir, { hosts: HOSTS });
  writeApply(dir, plan);
  const cc = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  assert.equal(cc.model, 'x');
  assert.equal(cc.hooks.PreToolUse.length, 2);
  assert.equal(cc.hooks.PreToolUse[0].hooks[0].command, 'user-hook.sh');
  assert.match(cc.hooks.PreToolUse[1].hooks[0].command, /exec sh "\$d\/\.go-getter\/bin\/go-getter" hook pre-tool --host claude-code --project "\$d"'$/);
  for (const f of ['.codex/hooks.json', '.cursor/hooks.json', '.github/hooks/go-getter.json', '.opencode/plugins/go-getter.js', '.githooks/pre-push', '.go-getter/bin/go-getter']) {
    assert.ok(lstatSync(path.join(dir, f)).isFile(), f);
  }
  const gemini = JSON.parse(readFileSync(path.join(dir, '.gemini/settings.json'), 'utf8'));
  assert.deepEqual(gemini.context.fileName, ['AGENTS.md']);
  assert.ok(gemini.hooks.BeforeTool[0].hooks[0].command.includes('--host gemini-cli'));
  assert.equal(readlinkSync(path.join(dir, 'CLAUDE.md')), 'AGENTS.md');
  const agents = readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('# Project\n\nHand-written intro.\n'));
  assert.match(agents, /Blocked by host hooks[\s\S]*no-env title/);
  assert.equal(execFileSync('git', ['config', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).trim(), '.githooks');
  // Second run changes nothing.
  assert.deepEqual(diffApply(dir, planApply(dir, { hosts: HOSTS })), []);
  writeApply(dir, planApply(dir, { hosts: HOSTS }));
  assert.equal(JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8')).hooks.PreToolUse.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('removing the last tier-2 guardrail removes go-getter hooks but not user hooks', () => {
  const dir = project();
  writeApply(dir, planApply(dir, { hosts: ['claude-code'] }));
  rmSync(path.join(dir, 'docs/guardrails/no-env.md'));
  const plan = planApply(dir, { hosts: ['claude-code'] });
  assert.ok(diffApply(dir, plan).includes('differs: .claude/settings.json'));
  writeApply(dir, plan);
  const cc = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(cc.hooks.PreToolUse.map((h) => h.hooks[0].command), ['user-hook.sh']);
  rmSync(dir, { recursive: true, force: true });
});

test('section and hook-list helpers', () => {
  assert.equal(withSection('# A\n', 'S'), '# A\n\nS\n');
  const once = withSection('# A\n', '<!-- go-getter:start -->old<!-- go-getter:end -->');
  assert.equal(withSection(once, '<!-- go-getter:start -->new<!-- go-getter:end -->'), '# A\n\n<!-- go-getter:start -->new<!-- go-getter:end -->\n');
  assert.deepEqual(upsert([{ a: 1 }, { command: '.go-getter/bin/go-getter hook x' }], null), [{ a: 1 }]);
  // An entry written in the old relative shape is replaced by the walk-up one, never duplicated next to it.
  const walkUp = { command: 'exec sh "$d/.go-getter/bin/go-getter" hook pre-tool --host claude-code --project "$d"' };
  assert.deepEqual(upsert([{ a: 1 }, { command: 'sh .go-getter/bin/go-getter hook pre-tool --host claude-code' }], walkUp), [{ a: 1 }, walkUp]);
  assert.deepEqual(upsert([{ a: 1 }, walkUp], null), [{ a: 1 }]);
  // The same holds for the earlier walk-up shape that was not wrapped in `sh -c`.
  const wrapped = { command: `sh -c '${walkUp.command}'` };
  assert.deepEqual(upsert([{ a: 1 }, walkUp], wrapped), [{ a: 1 }, wrapped]);
});

test('hook runtime blocks denied paths in each host format', () => {
  const dir = project();
  const read = { tool_name: 'Read', tool_input: { file_path: path.join(dir, '.env') } };
  const bash = { tool_name: 'Bash', tool_input: { command: 'cat secrets/prod/key.json | head' } };
  const ok = { tool_name: 'Read', tool_input: { file_path: 'src/index.js' } };
  assert.ok(candidatePaths(read, dir).includes('.env'));
  assert.equal(evaluatePreTool(dir, read).deny, true);
  assert.equal(evaluatePreTool(dir, bash).deny, true);
  assert.equal(evaluatePreTool(dir, ok).deny, false);
  assert.equal(respond('claude-code', evaluatePreTool(dir, read)).code, 2);
  const cp = respond('copilot', evaluatePreTool(dir, read));
  assert.equal(cp.code, 0);
  assert.equal(JSON.parse(cp.stdout).permissionDecision, 'deny');
  // Through the CLI, as a host would call it.
  const res = spawnSync(process.execPath, [cli, 'hook', 'pre-tool', '--host', 'claude-code', '--project', dir], { input: JSON.stringify(read), encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /blocked by guardrail no-env/);
  const allowed = spawnSync(process.execPath, [cli, 'hook', 'pre-tool', '--host', 'claude-code', '--project', dir], { input: JSON.stringify(ok), encoding: 'utf8' });
  assert.equal(allowed.status, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('go-getter check runs tier-3 guardrails and fails on a violation', async () => {
  const dir = project({ tier2: false });
  assert.deepEqual((await runTier3(dir)).map((r) => r.ok), [true]);
  writeFileSync(path.join(dir, 'AGENTS.md'), 'x\n'.repeat(61));
  const results = await runTier3(dir);
  assert.equal(results[0].ok, false);
  assert.match(results[0].message, /61 lines, cap is 60/);
  const res = spawnSync(process.execPath, [cli, 'check', '--project', dir], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /FAIL agents-cap/);
  rmSync(dir, { recursive: true, force: true });
});

test('a knowledge base adds session-start nudge hooks on every host that has one', () => {
  const dir = project({ tier2: false });
  mkdirSync(path.join(dir, 'docs/decisions'), { recursive: true });
  writeApply(dir, planApply(dir, { hosts: HOSTS }));
  const cc = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  assert.match(cc.hooks.SessionStart[0].hooks[0].command, /hook session-start --host claude-code/);
  assert.equal(cc.hooks.PreToolUse.length, 1); // only the user's own hook; no tier-2 rules
  assert.match(JSON.parse(readFileSync(path.join(dir, '.codex/hooks.json'), 'utf8')).hooks.SessionStart[0].hooks[0].command, /session-start/);
  assert.match(JSON.parse(readFileSync(path.join(dir, '.cursor/hooks.json'), 'utf8')).hooks.sessionStart[0].command, /session-start/);
  assert.match(JSON.parse(readFileSync(path.join(dir, '.gemini/settings.json'), 'utf8')).hooks.SessionStart[0].hooks[0].command, /session-start/);
  const cp = JSON.parse(readFileSync(path.join(dir, '.github/hooks/go-getter.json'), 'utf8'));
  assert.deepEqual(Object.keys(cp.hooks), ['sessionStart']);
  rmSync(dir, { recursive: true, force: true });
});

test('session-start runs the vendored nudges and never fails', () => {
  const dir = project({ tier2: false });
  execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'chore: x'], { cwd: dir });
  const res = spawnSync(process.execPath, [cli, 'hook', 'session-start', '--host', 'claude-code', '--project', dir], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /capture skill/);
  rmSync(dir, { recursive: true, force: true });
});

test('commit-message builtin ignores merge commits and flags bad subjects', async () => {
  const { default: commitMessage } = await import('../src/checks/builtin/commit-message.mjs');
  const dir = project({ tier2: false });
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' });
  g('commit', '-q', '--allow-empty', '-m', 'chore: base');
  g('branch', 'base');
  g('commit', '-q', '--allow-empty', '-m', 'feat: good');
  const pattern = '^(feat|fix|chore)(\\([a-z0-9-]+\\))?!?: .+';
  assert.equal(commitMessage({ project: dir, args: { pattern, base: 'base' } }).ok, true);
  g('commit', '-q', '--allow-empty', '-m', 'Bad subject');
  const r = commitMessage({ project: dir, args: { pattern, base: 'base' } });
  assert.equal(r.ok, false);
  assert.match(r.message, /Bad subject/);
  rmSync(dir, { recursive: true, force: true });
});

test('kilo and opencode get project-local skills whose shared references resolve; apply --check covers them', () => {
  const dir = project({ tier2: false });
  const plan = planApply(dir, { hosts: ['kilo', 'claude-code'] });
  assert.equal(plan.skills, true);
  writeApply(dir, plan);
  const skillsDir = path.join(dir, '.agents/skills');
  const skills = readdirSync(skillsDir);
  assert.ok(skills.includes('capture') && skills.includes('go-getter-init'));
  assert.ok(!skills.includes('index.json'));
  let refs = 0;
  for (const base of ['.agents/skills', '.claude/skills']) {
    for (const s of skills) {
      const text = readFileSync(path.join(dir, base, s, 'SKILL.md'), 'utf8');
      for (const [ref] of text.matchAll(/\.\.\/[A-Za-z0-9_./-]+/g)) {
        assert.ok(existsSync(path.join(dir, base, s, ref)), `${base}/${s} -> ${ref}`);
        refs++;
      }
    }
  }
  assert.ok(refs > 0);
  assert.deepEqual(diffApply(dir, planApply(dir, { hosts: ['kilo', 'claude-code'] })), []);
  writeFileSync(path.join(dir, '.agents/skills/capture/SKILL.md'), 'edited');
  assert.ok(diffApply(dir, planApply(dir, { hosts: ['kilo', 'claude-code'] })).some((p) => p.startsWith('modified: .agents/skills/capture/SKILL.md')));
  assert.equal(planApply(dir, { hosts: ['claude-code'] }).skills, false);
  rmSync(dir, { recursive: true, force: true });
});

test('the generated CI workflow runs on pushes to the default branch it is given', () => {
  assert.match(ciWorkflow({ branch: 'trunk' }), /branches: \[trunk\]/);
  assert.match(ciWorkflow(), /branches: \[main\]/);
});

// The default branch is the remote's answer, never a guess made on a detached CI checkout (review of the rename to master).
test('the workflow keeps its branch where the remote does not name one, and quotes odd branch names', async () => {
  const { execFileSync } = await import('node:child_process');
  const { defaultBranch } = await import('../src/git-env.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-branch-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('commit', '-q', '--allow-empty', '-m', 'chore: x');
  assert.deepEqual(defaultBranch(dir), { name: 'master', known: false });
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  assert.deepEqual(defaultBranch(dir), { name: 'master', known: true });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '--detach');
  assert.deepEqual(defaultBranch(dir), { name: null, known: false });
  assert.match(ciWorkflow({ branch: 'release,v2' }), /branches: \["release,v2"\]/);
  rmSync(dir, { recursive: true, force: true });
});

test('apply vendors the CLI, the runner uses it with npx unavailable, and a go-getter checkout gets no copy', () => {
  const dir = project();
  const plan = planApply(dir, { hosts: HOSTS, skills: false });
  const vendored = Object.keys(plan.outputs).filter((p) => p.startsWith('.go-getter/cli/'));
  assert.ok(vendored.includes(`${cliDir(version)}/compiler/bin/go-getter.mjs`));
  assert.ok(vendored.includes(`${cliDir(version)}/package.json`));
  assert.ok(vendored.some((p) => p.startsWith(`${cliDir(version)}/src/packs/`)));
  assert.ok(!vendored.some((p) => /\/test\//.test(p)), 'tests are not copied');
  writeApply(dir, plan);
  const bin = path.join(dir, 'fake-bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho "npm error code EALLOWGIT" >&2\nexit 1\n', { mode: 0o755 });
  const res = spawnSync('sh', ['.go-getter/bin/go-getter', 'check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GO_GETTER_CLI: '' } });
  assert.doesNotMatch(res.stderr, /EALLOWGIT|not enforced/);
  assert.match(res.stdout, /go-getter check: \d+\/\d+ passed/);
  assert.deepEqual(diffApply(dir, planApply(dir, { hosts: HOSTS, skills: false })), [], 'a second run is clean');
  rmSync(dir, { recursive: true, force: true });
  const checkout = project();
  mkdirSync(path.join(checkout, 'compiler/bin'), { recursive: true });
  writeFileSync(path.join(checkout, 'compiler/bin/go-getter.mjs'), '');
  writeFileSync(path.join(checkout, 'package.json'), '{\n  "name": "go-getter"\n}\n');
  assert.deepEqual(Object.keys(planApply(checkout, { hosts: ['claude-code'], skills: false }).outputs).filter((p) => p.startsWith('.go-getter/cli/')), []);
  rmSync(checkout, { recursive: true, force: true });
});

test('the generated CI workflow takes permissions, concurrency and action refs from the ci-workflow setting', () => {
  const options = {
    permissions: 'per-job',
    concurrency: { group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': true },
    checkout: 'actions/checkout@abc # v9',
    'setup-node': 'actions/setup-node@def # v9',
  };
  const yml = ciWorkflow({ checks: { test: 'npm test' }, node: { version: '22' }, options });
  assert.doesNotMatch(yml, /^permissions:/m);
  assert.equal(yml.match(/^    permissions:\n      contents: read$/gm).length, 2);
  assert.match(yml, /^concurrency:\n  group: .*\n  cancel-in-progress: true$/m);
  assert.doesNotMatch(yml, /3d3c42e|820762786/);
  assert.equal(yml.match(/actions\/checkout@abc # v9/g).length, 2);
  assert.equal(yml.match(/actions\/setup-node@def # v9/g).length, 2);
  assert.match(ciWorkflow(), /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(ciWorkflow(), /concurrency/);
});
