import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findHostSpecificLanguage } from '../src/checks/neutral.mjs';
import { guardrailProblems } from '../src/checks/guardrails.mjs';
import { tagProblems } from '../src/checks/tags.mjs';
import { oldestSupportedLts, floorFromEngines } from '../src/checks/node-floor.mjs';
import { readArtifacts, readTagVocabulary } from '../src/artifacts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'compiler/bin/go-getter.mjs');

const run = (...args) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }) };
  } catch (e) {
    return { code: e.status, out: `${e.stdout}${e.stderr}` };
  }
};

test('neutral, guardrails and tags checks pass on this repo', () => {
  for (const name of ['neutral', 'guardrails', 'tags']) {
    const r = run('check', name);
    assert.equal(r.code, 0, `${name}: ${r.out}`);
  }
});

test('neutral check flags host names and host directories', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-neutral-'));
  mkdirSync(path.join(dir, 'skills/x'), { recursive: true });
  writeFileSync(path.join(dir, 'skills/x/SKILL.md'), 'Use the agent.\nOpen .claude/settings.json in Claude Code.\nMove the cursor position.\n');
  const problems = findHostSpecificLanguage(dir);
  assert.equal(problems.length, 2);
  assert.ok(problems.every((p) => p.includes(':2:')));
  rmSync(dir, { recursive: true, force: true });
});

test('guardrail check flags missing enforcement, missing run and unmarked advisory rules', () => {
  const mk = (file, enforcement, body = '') => ({ file, data: { 'go-getter': { enforcement } }, body });
  const problems = guardrailProblems([
    { file: 'a.md', data: {}, body: '' },
    mk('b.md', [{ tier: 3, check: 'x' }]),
    mk('c.md', [{ tier: 1, check: 'x' }], 'Must do x.'),
    mk('d.md', [{ tier: 1, check: 'x' }], 'Advisory (tier 1 only).'),
    mk('e.md', [{ tier: 4, check: '' }]),
  ]);
  assert.deepEqual(problems, [
    'a.md: missing go-getter.enforcement',
    'b.md: enforcement[0] tier 3 needs run',
    'c.md: tier-1-only guardrail must say it is advisory',
    'e.md: enforcement[0].tier must be 1, 2 or 3',
    'e.md: enforcement[0].check is required',
  ]);
});

test('tag check flags unknown tags and non-list tags', () => {
  const vocab = new Set(['a']);
  assert.deepEqual(tagProblems([{ file: 'x.md', data: { tags: ['a', 'b'] } }, { file: 'y.md', data: { tags: 'a' } }], vocab), [
    'x.md: tag "b" is not in docs/skills/tags.md',
    'y.md: tags must be a list',
  ]);
});

test('tag vocabulary and artifacts load from docs/', () => {
  const vocab = readTagVocabulary(root);
  assert.ok(vocab.has('model-routing'));
  assert.ok(readArtifacts(root).length > 40);
});

test('node floor picks the oldest LTS line not past end of life', () => {
  const schedule = {
    v20: { lts: '2023-10-24', end: '2026-04-30' },
    v22: { lts: '2024-10-29', end: '2027-04-30' },
    v24: { lts: '2025-10-28', end: '2028-04-30' },
    v25: { start: '2025-10-01', end: '2026-06-01' },
    v26: { lts: '2026-10-28', end: '2029-04-30' },
  };
  assert.equal(oldestSupportedLts(schedule, '2026-10-05'), 22);
  assert.equal(oldestSupportedLts(schedule, '2027-05-01'), 24);
  assert.equal(oldestSupportedLts(schedule, '2026-01-01'), 20);
  assert.equal(floorFromEngines('>=22'), 22);
  assert.equal(floorFromEngines('>=22.0.0'), 22);
  assert.equal(floorFromEngines('^22'), null);
});

test('check versions passes on this repo and reports a drifted manifest, a missing one and a wrong tag', async () => {
  const { versionProblems } = await import('../src/checks/versions.mjs');
  assert.equal(run('check', 'versions').code, 0);
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-versions-'));
  try {
    mkdirSync(path.join(dir, 'plugins/go-getter/.claude-plugin'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"version":"1.2.3"}');
    writeFileSync(path.join(dir, 'gemini-extension.json'), '{"version":"1.2.2"}');
    writeFileSync(path.join(dir, 'plugins/go-getter/plugin.json'), '{"version":"1.2.3"}');
    const problems = versionProblems({ root: dir, tag: 'v1.2.4' });
    assert.ok(problems.some((p) => p.startsWith('tag v1.2.4')));
    assert.ok(problems.some((p) => p.startsWith('gemini-extension.json: version 1.2.2')));
    assert.ok(problems.some((p) => p === 'skills/index.json: missing'));
    assert.ok(!problems.some((p) => p.startsWith('plugins/go-getter/plugin.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill-refs check flags an unbundled docs/skills reference and passes this repo', async () => {
  const { skillRefProblems } = await import('../src/checks/skill-refs.mjs');
  assert.equal(run('check', 'skill-refs').code, 0);
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-skillrefs-'));
  mkdirSync(path.join(dir, 'src/skills/x'), { recursive: true });
  writeFileSync(
    path.join(dir, 'src/skills/x/SKILL.md'),
    [
      'Follow `docs/skills/defining-a-thing.md`.',
      'When `docs/skills/other-thing.md` exists, read it.',
      'Check `docs/skills/tags.md`.',
      'Use `docs/skills/{product,process}-track-roles.md`.',
      'Read docs/skills/tags.md.',
    ].join('\n'),
  );
  const problems = skillRefProblems(dir);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /SKILL\.md:1: names docs\/skills\/defining-a-thing\.md/);
  rmSync(dir, { recursive: true, force: true });
});
