// S10 of docs/plans/single-run-flow.md (and the answers of S8): the run's parameters are project answers read like `run-grants`, each with its
// default and exactly one recommended option in the pack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runParams, PARAMS } from '../src/runs/params.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IDS = ['delivery', 'empty-run', 'slot-tool', 'landing', 'ci-log', 'finish-checks', 'commit-subject', 'attribution', 'ci-repo-ask', 'disk-floor-mb', 'context-calls', 'self-accept'];
const project = (frontmatter) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gg-params-'));
  mkdirSync(path.join(dir, 'docs/decisions'), { recursive: true });
  if (frontmatter) writeFileSync(path.join(dir, 'docs/decisions/0001-p.md'), `---\nid: 0001-p\ntitle: p\nstatus: active\ndate: 2026-10-05\ntags: [roadmap]\ngo-getter:\n${frontmatter}\n---\n\n## Decision\n\nx\n`);
  return dir;
};

test('every parameter is read with its default when the project answered nothing', () => {
  const dir = project();
  try {
    const p = runParams(dir);
    assert.deepEqual(Object.keys(p).sort(), [...IDS].sort());
    assert.deepEqual(p, { delivery: 'per-phase', 'empty-run': 'none', 'slot-tool': 'pool', landing: 'ship', 'ci-log': 'watch', 'finish-checks': 'step-check', 'commit-subject': 'conventional', attribution: 'trailers', 'ci-repo-ask': 'detect', 'disk-floor-mb': 2048, 'context-calls': 150, 'self-accept': 'off' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an answer is read the way run-grants is, and an unknown value falls back to the default', () => {
  const dir = project('  delivery: per-run\n  slot-tool: worktree\n  disk-floor-mb: "4096"\n  landing: nonsense\n  empty-run: note-pr');
  try {
    const p = runParams(dir);
    assert.equal(p.delivery, 'per-run');
    assert.equal(p['slot-tool'], 'worktree');
    assert.equal(p['disk-floor-mb'], 4096);
    assert.equal(p.landing, 'ship');
    assert.equal(p['empty-run'], 'note-pr');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the hitl pack asks each parameter with exactly one recommended option, and it is the default', () => {
  const pack = JSON.parse(readFileSync(path.join(root, 'src/packs/hitl/pack.json'), 'utf8'));
  for (const id of IDS) {
    const q = pack.questions.find((x) => x.id === id);
    assert.ok(q, `${id} is asked`);
    if (id === 'disk-floor-mb' || id === 'context-calls') {
      assert.equal(String(q.default), String(PARAMS[id].default));
      continue;
    }
    assert.equal(q.options.filter((o) => o.recommended).length, 1, `${id} has one recommended option`);
    assert.equal(q.options.find((o) => o.recommended).id, PARAMS[id].default, `${id}: the recommended option is the default`);
    assert.deepEqual(q.options.map((o) => o.id).sort(), [...PARAMS[id].options].sort(), `${id}: the options are the ones the code reads`);
    assert.ok(pack.outputs[id], `${id} has an output`);
  }
  const check = spawnSync(process.execPath, [path.join(root, 'compiler/bin/go-getter.mjs'), 'check', 'packs'], { cwd: root, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});
