// An upgrade runs the new version and loses no edits (akasha issue 33).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planApply, applyPlan, runnerScript, cliDir } from '../../src/apply.mjs';
import { withGeneratedBy } from '../../src/rendered.mjs';
import { hashContent } from '../../src/reconcile.mjs';
import { runUpdate } from '../../src/update.mjs';
import { upsert } from '../../src/hosts/hook-events.mjs';
import { planRemove, applyRemove } from '../../src/remove.mjs';
import { driftNudge, readManifest } from '../../src/manifest.mjs';
import { loadPack } from '../../src/packs.mjs';
import { planRender, applyRender } from '../../src/render.mjs';
import { parseFrontmatter, stringifyFrontmatter } from '../../src/frontmatter.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { version } = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
const ours = { type: 'command', command: 'sh .go-getter/bin/go-getter hook session-start --host claude-code' };
const mine = { type: 'command', command: 'my-own-hook' };

test('a hook of the user\'s in a group with go-getter\'s stays', () => {
  assert.deepEqual(upsert([{ hooks: [mine, ours] }], { hooks: [ours] }), [{ hooks: [mine] }, { hooks: [ours] }]);
  assert.deepEqual(upsert([{ hooks: [ours] }], null), []);
});

function adopted() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-upgrade-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(path.join(dir, 'AGENTS.md'), '# Project\n');
  const pack = loadPack(path.join(repo, 'src/packs/git-workflow/pack.json'));
  const answers = Object.fromEntries(pack.questions.filter((q) => q.default !== undefined || q.options).map((q) => [q.id, q.default ?? (q.options.find((o) => o.recommended) ?? q.options[0]).id]));
  applyRender({ root: dir, plan: planRender({ root: dir, pack, answers, acceptedBy: 'a person', date: '2026-10-09', detect: {} }) });
  applyPlan(dir, planApply(dir, { hosts: ['claude-code'], skills: false }));
  const rails = path.join(dir, 'docs/guardrails');
  return { dir, rails, names: readdirSync(rails).filter((f) => f !== 'INDEX.md') };
}

test('a hook moved into go-getter\'s group survives two updates and a remove', () => {
  const { dir } = adopted();
  const file = path.join(dir, '.claude/settings.json');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  const [event, groups] = Object.entries(settings.hooks)[0];
  groups.find((g) => JSON.stringify(g).includes('go-getter')).hooks.unshift(mine);
  writeFileSync(file, JSON.stringify(settings, null, 2));
  const has = () => existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')).hooks?.[event] ?? []).some((g) => g.hooks.some((h) => h.command === mine.command));
  for (const date of ['2026-10-10', '2026-10-11']) {
    runUpdate(dir, { root: repo, date });
    assert.ok(has(), date);
  }
  applyRemove(dir, planRemove(dir));
  assert.ok(has(), 'after remove');
});

test('an edited guardrail is kept and reported, with or without a recorded hash, and --force takes the new one', () => {
  for (const recorded of [true, false]) {
    const { dir, rails, names } = adopted();
    const file = path.join(rails, names[0]);
    let text = readFileSync(file, 'utf8');
    assert.ok(parseFrontmatter(text).data['go-getter'].rendered, 'the render records its hash');
    if (!recorded) {
      const { data, body } = parseFrontmatter(text);
      delete data['go-getter'].rendered;
      text = stringifyFrontmatter(data, body);
    }
    writeFileSync(file, `${text}\nA paragraph of mine.\n`);
    const { modified } = runUpdate(dir, { root: repo, date: '2026-10-10' });
    assert.ok(modified.some((m) => m.path === `docs/guardrails/${names[0]}`), JSON.stringify(modified));
    assert.match(readFileSync(file, 'utf8'), /A paragraph of mine/);
    runUpdate(dir, { root: repo, date: '2026-10-10', force: true });
    assert.doesNotMatch(readFileSync(file, 'utf8'), /A paragraph of mine/);
  }
});

test('a field added to the frontmatter is an edit too', () => {
  const { dir, rails, names } = adopted();
  const file = path.join(rails, names[0]);
  const { data, body } = parseFrontmatter(readFileSync(file, 'utf8'));
  delete data['go-getter'].rendered;
  writeFileSync(file, stringifyFrontmatter({ ...data, 'enforced-by': 'my own note' }, body));
  runUpdate(dir, { root: repo, date: '2026-10-10' });
  assert.equal(parseFrontmatter(readFileSync(file, 'utf8')).data['enforced-by'], 'my own note');
});

test('an unedited project updates with nothing reported', () => {
  const { dir } = adopted();
  assert.deepEqual(runUpdate(dir, { root: repo, date: '2026-10-10' }).modified, []);
});

test('the runner runs the copy of its own version and not one an earlier version left', () => {
  const { dir } = adopted();
  const stale = path.join(dir, '.go-getter/cli/compiler/bin');
  mkdirSync(stale, { recursive: true });
  writeFileSync(path.join(stale, 'go-getter.mjs'), 'console.log("stale")\n');
  const copy = path.join(dir, '.go-getter/cli/9.9.9/compiler/bin');
  mkdirSync(copy, { recursive: true });
  writeFileSync(path.join(copy, 'go-getter.mjs'), 'console.log("9.9.9")\n');
  writeFileSync(path.join(dir, '.go-getter/cli/9.9.9/package.json'), '{}');
  const runner = path.join(dir, 'runner');
  writeFileSync(runner, runnerScript('9.9.9'));
  const r = spawnSync('sh', [runner], { cwd: dir, encoding: 'utf8', env: { ...process.env, GO_GETTER_CLI: '', GO_GETTER_REPO: path.join(dir, 'none') } });
  assert.equal(r.stdout.trim(), '9.9.9');
});

test('a newer installed plugin is noticed, with a command that runs the newer CLI', () => {
  const { dir } = adopted();
  const home = mkdtempSync(path.join(tmpdir(), 'gg-home-'));
  const installPath = path.join(home, 'cache/99.0.0');
  const file = path.join(home, '.claude/plugins/installed_plugins.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ plugins: { 'go-getter@go-getter': [{ version: '99.0.0', scope: 'user', installPath }] } }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const head = `go-getter 99.0.0 installed, project at ${readManifest(dir).version}: run `;
    assert.equal(driftNudge(dir, repo), `${head}npx --yes github:vivantel/go-getter#v99.0.0 update`);
    const cli = path.join(installPath, 'skills/go-getter-init/cli/compiler/bin/go-getter.mjs');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    assert.equal(driftNudge(dir, repo), `${head}node "${cli}" update`);
  } finally {
    process.env.HOME = saved;
  }
});

// The pack-rendered knowledge-base files of an adopted project.
const rendered = (dir) => ['decisions', 'facts', 'guardrails', 'procedures', 'skills']
  .flatMap((kind) => (existsSync(path.join(dir, 'docs', kind)) ? readdirSync(path.join(dir, 'docs', kind)).map((f) => path.join(dir, 'docs', kind, f)) : []))
  .filter((file) => parseFrontmatter(readFileSync(file, 'utf8')).data['go-getter']?.['generated-by']);

// As a version that recorded no hash (0.13.0 and earlier) wrote them.
const unstamp = (text) => text.replace(/^  rendered: .*\r?\n/m, '');
const crlf = (text) => text.replace(/\n/g, '\r\n');

test('a project made by a version that recorded no hash updates with nothing reported', () => {
  const { dir } = adopted();
  for (const file of rendered(dir)) writeFileSync(file, unstamp(readFileSync(file, 'utf8')));
  assert.deepEqual(runUpdate(dir, { root: repo, date: '2026-10-10' }).modified, []);
});

test('a comment added to the frontmatter is an edit, and the file stays byte for byte', () => {
  for (const recorded of [true, false]) {
    const { dir, rails, names } = adopted();
    const file = path.join(rails, names[0]);
    const read = () => readFileSync(file, 'utf8');
    const text = (recorded ? read() : unstamp(read())).replace('\ngo-getter:\n', '\n# why we keep this\ngo-getter:\n');
    writeFileSync(file, text);
    const { modified } = runUpdate(dir, { root: repo, date: '2026-10-10' });
    assert.ok(modified.some((m) => m.path === `docs/guardrails/${names[0]}`), JSON.stringify(modified));
    assert.equal(read(), text);
  }
});

test('a kept file of an older pack version changes in its generated-by line only', () => {
  const { dir, rails, names } = adopted();
  const file = path.join(rails, names[0]);
  const now = readFileSync(file, 'utf8');
  const by = /generated-by: (\S+)/.exec(now)[1];
  const edited = `${now.replace(by, 'git-workflow@0.0.1').replace('\ngo-getter:\n', '\n# mine\ntitle-was:   "spaced"   # and this\ngo-getter:\n')}\nA paragraph of mine.\n`;
  for (const text of [edited, crlf(edited)]) {
    writeFileSync(file, text);
    runUpdate(dir, { root: repo, date: '2026-10-10' });
    assert.equal(readFileSync(file, 'utf8'), text.replace('git-workflow@0.0.1', by));
  }
});

test('a CRLF checkout reports only what was edited, and unedited files keep their line endings', () => {
  for (const recorded of [true, false]) {
    const { dir, rails, names } = adopted();
    const files = rendered(dir);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, crlf(recorded ? text : unstamp(text)));
    }
    const before = files.map((f) => readFileSync(f, 'utf8'));
    assert.deepEqual(runUpdate(dir, { root: repo, date: '2026-10-10' }).modified, []);
    // A file without a hash gains one; either way it stays CRLF throughout.
    const after = files.map((f) => readFileSync(f, 'utf8'));
    assert.deepEqual(after.map(unstamp), before.map(unstamp));
    if (recorded) assert.deepEqual(after, before);
    const file = path.join(rails, names[0]);
    writeFileSync(file, `${readFileSync(file, 'utf8')}\r\nMine.\r\n`);
    assert.deepEqual(runUpdate(dir, { root: repo, date: '2026-10-10' }).modified.map((m) => m.path), [`docs/guardrails/${names[0]}`]);
  }
});

test('an interrupted apply leaves a copy the runner does not trust, and the old runner in place', () => {
  const { dir } = adopted();
  const runner = path.join(dir, '.go-getter/bin/go-getter');
  writeFileSync(runner, '# the runner of before\n');
  rmSync(path.join(dir, '.go-getter/cli'), { recursive: true });
  const plan = planApply(dir, { hosts: ['claude-code'], skills: false, force: true });
  // A directory where the copy wants a file stops the write part way.
  mkdirSync(path.join(dir, cliDir(version), 'compiler/src/update.mjs'), { recursive: true });
  assert.throws(() => applyPlan(dir, plan), /EISDIR/);
  assert.equal(existsSync(path.join(dir, cliDir(version), 'package.json')), false);
  assert.equal(readFileSync(runner, 'utf8'), '# the runner of before\n');
});

test('an upgrade from the flat layout runs the new copy and keeps the edited guardrail and the user\'s hook', () => {
  const { dir, rails, names } = adopted();
  // Back to what an old version left: one flat copy, the runner for it, both owned in the manifest, and no recorded hash.
  const manifestFile = path.join(dir, '.go-getter/manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  for (const rel of Object.keys(manifest.files)) if (rel.startsWith('.go-getter/cli/')) delete manifest.files[rel];
  rmSync(path.join(dir, '.go-getter/cli'), { recursive: true });
  const stale = '.go-getter/cli/compiler/bin/go-getter.mjs';
  const own = (rel, content) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
    manifest.files[rel] = { ...manifest.files[rel], hash: hashContent(content) };
  };
  own(stale, 'console.log("stale")\n');
  const runner = '.go-getter/bin/go-getter';
  own(runner, `#!/bin/sh\nexec node "${path.join(dir, stale)}" "$@"\n`);
  writeFileSync(manifestFile, JSON.stringify(manifest));
  for (const file of rendered(dir)) writeFileSync(file, unstamp(readFileSync(file, 'utf8')));
  const guardrail = path.join(rails, names[0]);
  writeFileSync(guardrail, `${readFileSync(guardrail, 'utf8')}\nA paragraph of mine.\n`);
  const settingsFile = path.join(dir, '.claude/settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const [event, groups] = Object.entries(settings.hooks)[0];
  groups.find((g) => JSON.stringify(g).includes('go-getter')).hooks.unshift(mine);
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

  runUpdate(dir, { root: repo, date: '2026-10-10' });

  const fakes = mkdtempSync(path.join(tmpdir(), 'gg-fakes-'));
  writeFileSync(path.join(fakes, 'npx'), '#!/bin/sh\necho npx-ran\n');
  chmodSync(path.join(fakes, 'npx'), 0o755);
  const run = () => spawnSync('sh', [path.join(dir, runner), 'check', '--stage', 'pre-commit'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${fakes}${path.delimiter}${process.env.PATH}`, GO_GETTER_CLI: '', GO_GETTER_REPO: path.join(fakes, 'none') } });
  const copy = path.join(dir, cliDir(version), 'compiler/bin/go-getter.mjs');
  const real = readFileSync(copy, 'utf8');
  const first = run();
  assert.doesNotMatch(first.stdout + first.stderr, /stale|npx-ran|Error/);
  assert.equal(first.status, 0, first.stderr);
  writeFileSync(copy, 'console.log("new copy")\n');
  assert.equal(run().stdout.trim(), 'new copy');
  writeFileSync(copy, real);
  assert.match(readFileSync(guardrail, 'utf8'), /A paragraph of mine/);
  assert.ok(JSON.parse(readFileSync(settingsFile, 'utf8')).hooks[event].some((g) => g.hooks.some((h) => h.command === mine.command)));

  rmSync(path.join(dir, cliDir(version)), { recursive: true });
  mkdirSync(path.join(dir, path.dirname(stale)), { recursive: true });
  writeFileSync(path.join(dir, stale), 'console.log("stale")\n');
  assert.equal(run().stdout.trim(), 'npx-ran');
});

// Runners started together each find no copy; one that has just been moved into place must not be removed by another.
test('the runner removes only a copy it found in place and incomplete', () => {
  assert.match(runnerScript('9.9.9'), /\[ ! -e "\$ROOT\/[^"]+" \] \|\| \{ [^}]+; \} \|\| rm -rf/);
});

test('moving generated-by touches the go-getter key only, not the same text elsewhere in the frontmatter', () => {
  const content = '---\nnote: |\n  generated-by: my own words\ngo-getter:\n  # why\n  generated-by: p@1.0.0\n---\n\nbody\n';
  assert.equal(withGeneratedBy(content, 'p@2.0.0'), content.replace('p@1.0.0', 'p@2.0.0'));
});
