// An upgrade runs the new version and loses no edits (akasha issue 33).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planApply, applyPlan, runnerScript } from '../../src/apply.mjs';
import { runUpdate } from '../../src/update.mjs';
import { upsert } from '../../src/hosts/hook-events.mjs';
import { planRemove, applyRemove } from '../../src/remove.mjs';
import { driftNudge, readManifest } from '../../src/manifest.mjs';
import { loadPack } from '../../src/packs.mjs';
import { planRender, applyRender } from '../../src/render.mjs';
import { parseFrontmatter, stringifyFrontmatter } from '../../src/frontmatter.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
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
  const runner = path.join(dir, 'runner');
  writeFileSync(runner, runnerScript('9.9.9'));
  const r = spawnSync('sh', [runner], { cwd: dir, encoding: 'utf8', env: { ...process.env, GO_GETTER_CLI: '' } });
  assert.equal(r.stdout.trim(), '9.9.9');
});

test('a newer installed plugin is noticed by a session running an older CLI', () => {
  const { dir } = adopted();
  const home = mkdtempSync(path.join(tmpdir(), 'gg-home-'));
  mkdirSync(path.join(home, '.claude/plugins'), { recursive: true });
  writeFileSync(path.join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'go-getter@go-getter': [{ version: '99.0.0', scope: 'user' }] } }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(driftNudge(dir, repo), `go-getter 99.0.0 installed, project at ${readManifest(dir).version}: run go-getter update`);
  } finally {
    process.env.HOME = saved;
  }
});
