// Step 6 of akasha's docs/plans/run-plan-efficiency.md: `plan review-packet <step>` writes what a reviewer reads (the step's spec, the
// diff, and only the guardrails and decisions that can apply to the diff). A rule that matches the diff is never left out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { cleanGitEnv } from '../src/git-env.mjs';
import { matchesAny } from '../src/glob.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanGitEnv(process.env) }).trim();
const REL = 'docs/plans/p.md';

const PLAN = `# P — plan

**Status legend**: x

### 1 Plain — [ ]
Class: implement · Effort: low · Needs: none · Check: \`true\`
Scope: src/
Context: the why of step one.
Do: change the source.
Done-when: it is changed.
Progress: 2026-01-01 the author concluded the cause was X.

### 2 Tagged, with data — [ ]
Class: implement · Effort: low · Data: restricted · Needs: none · Check: \`true\`
Tags: routing
Do: change the router.
Done-when: it routes.

### 3 Tagged, no data — [ ]
Class: implement · Effort: low · Needs: none · Check: \`true\`
Tags: routing
Do: change the router again.
Done-when: it routes again.

### 4 Elsewhere — [ ]
Repo: other
Class: implement · Effort: low · Needs: none · Check: \`true\`
Do: d.
Done-when: d.
`;

const rule = (id, { tags, run, restricted, status = 'active' }) =>
  [
    '---',
    `id: ${id}`,
    `title: Title of ${id}`,
    `status: ${status}`,
    'date: 2026-01-01',
    ...(tags ? [`tags: [${tags.join(', ')}]`] : []),
    ...(run || restricted ? ['go-getter:'] : []),
    ...(run ? ['  enforcement:', '    - tier: 3', '      check: a check', `      run: ${run}`] : []),
    ...(restricted ? ['  restricted-paths:', ...restricted.map((p) => `    - ${p}`)] : []),
    '---',
    '',
    'Body.',
    '',
  ].join('\n');

// path: the rule file; paths: what it declares (null: nothing); tags: its tags (null: none).
const RULES = [
  { file: 'docs/guardrails/deny-secrets.md', paths: ['secrets/', '*.pem'], tags: ['security'], run: 'builtin:deny-path paths="secrets/, *.pem"' },
  { file: 'docs/guardrails/agents-cap.md', paths: ['AGENTS.md'], tags: ['docs'], run: 'builtin:file-max-lines path=AGENTS.md max=150' },
  { file: 'docs/guardrails/bare.md', paths: null, tags: null },
  { file: 'docs/guardrails/command-check.md', paths: null, tags: null, run: 'node tools/check.mjs --base origin/main' },
  { file: 'docs/decisions/0001-routing.md', paths: null, tags: ['routing'] },
  { file: 'docs/decisions/0002-payments.md', paths: ['src/pay/'], tags: ['payments'], restricted: ['src/pay/'] },
  { file: 'docs/decisions/0003-old.md', paths: null, tags: null, status: 'superseded' },
];

function world() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-packet-')));
  const a = path.join(base, 'a');
  sh(base, 'init', '-q', '-b', 'main', a);
  sh(a, 'config', 'user.name', 'Owner');
  sh(a, 'config', 'user.email', 'owner@example.test');
  const write = (rel, text) => {
    mkdirSync(path.dirname(path.join(a, rel)), { recursive: true });
    writeFileSync(path.join(a, rel), text);
  };
  const commit = (subject) => {
    sh(a, 'add', '-A');
    sh(a, 'commit', '-q', '-m', subject);
    return sh(a, 'rev-parse', 'HEAD');
  };
  write(REL, PLAN);
  write('.gitignore', '.go-getter/state/\nout/\n');
  write('src/a.mjs', 'export const a = 1;\n');
  for (const r of RULES) write(r.file, rule(path.basename(r.file, '.md'), r));
  commit('docs: seed');
  const env = { ...cleanGitEnv(process.env), GO_GETTER_HOME: path.join(base, 'home') };
  return {
    a, base, write, commit,
    branch: (name) => sh(a, 'switch', '-q', '-c', name, 'main'),
    cli: (...args) => spawnSync(process.execPath, [cli, 'plan', 'review-packet', ...args], { cwd: a, env, encoding: 'utf8' }),
    read: (dir, name) => readFileSync(path.join(a, dir, name), 'utf8'),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const ok = (r) => {
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r;
};
// The two sections of rules.md as lists of rule files.
function sections(text) {
  const out = { matched: [], unscoped: [] };
  let at = null;
  for (const line of text.split('\n')) {
    if (/^## Matched/.test(line)) at = 'matched';
    else if (/^## Unscoped/.test(line)) at = 'unscoped';
    else if (/^#/.test(line)) at = null;
    const m = /^- (docs\/\S+\.md)/.exec(line);
    if (at && m) out[at].push(m[1]);
  }
  return out;
}
const lines = (n, prefix = 'x') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join('\n') + '\n';

test('a rule whose path matches is listed, one that does not is left out, one with no declaration is unscoped', () => {
  const w = world();
  try {
    w.branch('feat/one');
    w.write('secrets/key.txt', 'k\n');
    w.write('src/a.mjs', 'export const a = 2;\n');
    w.commit('feat: one');
    const r = ok(w.cli('1', '--base', 'main', '--out', 'out/p1'));
    const { matched, unscoped } = sections(w.read('out/p1', 'rules.md'));
    assert.ok(matched.includes('docs/guardrails/deny-secrets.md'), 'the rule whose path matches the diff is listed');
    const all = [...matched, ...unscoped];
    assert.ok(!all.includes('docs/guardrails/agents-cap.md'), 'a rule whose path does not match is left out');
    assert.ok(!all.includes('docs/decisions/0002-payments.md'), 'a rule whose restricted path does not match is left out');
    assert.ok(unscoped.includes('docs/guardrails/bare.md'), 'a rule with no path and no tag cannot be ruled out');
    assert.ok(unscoped.includes('docs/guardrails/command-check.md'), 'a check that is a command declares no governed path');
    assert.ok(!all.includes('docs/decisions/0003-old.md'), 'a superseded decision is not a rule in force');
    assert.deepEqual(readdirSync(path.join(w.a, 'out/p1')).sort(), ['diff.patch', 'packet.json', 'rules.md', 'spec.md']);
    assert.match(r.stdout.trim(), /^out\/p1: depth light; 3 changed lines; rules: 1 matched, \d+ unscoped$/);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'one line');

    const spec = w.read('out/p1', 'spec.md');
    for (const want of ['Do: change the source.', 'Done-when: it is changed.', 'Scope: src/', 'Context: the why of step one.']) assert.ok(spec.includes(want), want);
    assert.ok(!spec.includes('concluded'), 'no Progress line: never the author\'s cause or conclusion');
    assert.match(spec, /reading of code is unrestricted[^\n]*narrows the rule files, not the code/i);
    const diff = w.read('out/p1', 'diff.patch');
    assert.match(diff, /secrets\/key\.txt/);
    assert.match(diff, /src\/a\.mjs/);
  } finally {
    w.cleanup();
  }
});

test('a tag match lists the rule; a step that names Tags rules out a rule with other tags', () => {
  const w = world();
  try {
    w.branch('feat/tags');
    w.write('src/a.mjs', 'export const a = 3;\n');
    w.commit('feat: tags');
    ok(w.cli('3', '--base', 'main', '--out', 'out/p3'));
    const three = sections(w.read('out/p3', 'rules.md'));
    assert.ok(three.matched.includes('docs/decisions/0001-routing.md'), 'the step\'s tag matches the rule\'s tag');
    assert.match(w.read('out/p3', 'rules.md'), /0001-routing\.md.*tag `routing`/);
    // step 1 names no Tags: a rule that declares only tags cannot be ruled out by them
    ok(w.cli('1', '--base', 'main', '--out', 'out/p1'));
    const one = sections(w.read('out/p1', 'rules.md'));
    assert.ok(one.unscoped.includes('docs/decisions/0001-routing.md'));
  } finally {
    w.cleanup();
  }
});

test('--since holds only the later change and copies the earlier findings; without --findings it fails', () => {
  const w = world();
  try {
    w.branch('feat/since');
    w.write('src/a.mjs', 'export const a = 4;\n');
    const first = w.commit('feat: first');
    w.write('src/b.mjs', 'export const b = 1;\n');
    w.commit('fix: after review');
    w.write('findings.txt', 'BLOCK\nsrc/a.mjs:1, important, a finding\n');

    const bad = w.cli('1', '--since', first, '--out', 'out/s');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--since needs --findings <file>/);
    assert.ok(!existsSync(path.join(w.a, 'out/s')), 'nothing is written');

    ok(w.cli('1', '--since', first, '--findings', 'findings.txt', '--out', 'out/s'));
    const diff = w.read('out/s', 'diff.patch');
    assert.match(diff, /src\/b\.mjs/);
    assert.ok(!diff.includes('src/a.mjs'), 'the change before the sha is not in the diff');
    assert.equal(w.read('out/s', 'findings.md'), 'BLOCK\nsrc/a.mjs:1, important, a finding\n');
    assert.match(w.read('out/s', 'spec.md'), /findings\.md/);
    const packet = JSON.parse(w.read('out/s', 'packet.json'));
    assert.equal(packet.range.since, first);
    assert.ok(packet.files.includes('findings.md'));
  } finally {
    w.cleanup();
  }
});

test('the depth is named from the diff size and from Data, with the numbers used', () => {
  const w = world();
  try {
    w.branch('feat/light');
    w.write('src/a.mjs', lines(100));
    w.commit('feat: light');
    const light = JSON.parse(ok(w.cli('1', '--base', 'main', '--out', 'out/d', '--json')).stdout);
    assert.equal(light.depth, 'light');
    assert.deepEqual(light.lines, { added: 100, removed: 1, changed: 101 });
    assert.deepEqual(light.thresholds, { lightBelowLines: 150, deepAboveLines: 1000 });
    assert.deepEqual(light, JSON.parse(w.read('out/d', 'packet.json')), '--json prints packet.json');

    w.write('src/b.mjs', lines(100));
    w.commit('feat: standard');
    const standard = ok(w.cli('1', '--base', 'main', '--out', 'out/d'));
    assert.match(standard.stdout, /depth standard; 201 changed lines/);

    const data = JSON.parse(ok(w.cli('2', '--base', 'main', '--out', 'out/d', '--json')).stdout);
    assert.equal(data.depth, 'deep', 'a step with Data is reviewed deep whatever the size');
    assert.deepEqual(data.data, ['2']);
    const both = JSON.parse(ok(w.cli('1,2', '--base', 'main', '--out', 'out/d', '--json')).stdout);
    assert.deepEqual([both.steps, both.depth], [['1', '2'], 'deep']);
    assert.match(w.read('out/d', 'spec.md'), /## Step 1[\s\S]*## Step 2/);

    w.write('src/c.mjs', lines(900));
    w.commit('feat: big');
    assert.match(ok(w.cli('1', '--base', 'main', '--out', 'out/d')).stdout, /depth deep; 1101 changed lines/);
    assert.match(w.read('out/d', 'spec.md'), /Depth: deep \(1101 changed lines[^\n]*150[^\n]*1000/);
  } finally {
    w.cleanup();
  }
});

test('the same inputs give the same bytes, with no absolute path inside', () => {
  const w = world();
  try {
    w.branch('feat/same');
    w.write('secrets/key.txt', 'k\n');
    w.commit('feat: same');
    ok(w.cli('1', '--base', 'main', '--out', 'out/x'));
    ok(w.cli('1', '--base', 'main', '--out', 'out/y'));
    const names = readdirSync(path.join(w.a, 'out/x')).sort();
    assert.deepEqual(readdirSync(path.join(w.a, 'out/y')).sort(), names);
    for (const n of names) {
      assert.equal(w.read('out/x', n), w.read('out/y', n), n);
      assert.ok(!w.read('out/x', n).includes(w.base), `${n} holds no absolute path`);
    }
    // a second run into the same directory leaves it byte-identical, and a packet without --since drops an old findings.md
    writeFileSync(path.join(w.a, 'out/x', 'findings.md'), 'stale\n');
    ok(w.cli('1', '--base', 'main', '--out', 'out/x'));
    assert.deepEqual(readdirSync(path.join(w.a, 'out/x')).sort(), names);
  } finally {
    w.cleanup();
  }
});

test('the default directory is under .go-getter/state and the default base is the default branch\'s remote ref', () => {
  const w = world();
  try {
    const bare = path.join(w.base, 'remote.git');
    sh(w.base, 'init', '-q', '--bare', '-b', 'main', bare);
    sh(w.a, 'remote', 'add', 'origin', bare);
    sh(w.a, 'push', '-q', 'origin', 'main');
    w.branch('feat/default');
    w.write('AGENTS.md', 'x\n');
    w.commit('docs: agents');
    const r = ok(w.cli('1'));
    assert.match(r.stdout, /^\.go-getter\/state\/review-packets\/p-1: depth light; 1 changed lines; rules: 1 matched/);
    const packet = JSON.parse(w.read('.go-getter/state/review-packets/p-1', 'packet.json'));
    assert.equal(packet.range.base, 'origin/main');
    assert.deepEqual(packet.rules.matched.map((m) => m.file), ['docs/guardrails/agents-cap.md']);
  } finally {
    w.cleanup();
  }
});

test('refusals name the fix: an unknown step, another repository with no --repo-dir, an unknown flag', () => {
  const w = world();
  try {
    const none = w.cli('9', '--base', 'main');
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no step 9 in docs\/plans\/p\.md/);
    const other = w.cli('4', '--base', 'main');
    assert.equal(other.status, 1);
    assert.match(other.stderr, /--repo-dir <path>/);
    assert.equal(w.cli('1', '--nope').status, 2);
    assert.equal(w.cli().status, 2);
  } finally {
    w.cleanup();
  }
});

// Property: over several diffs, every rule that declares a path matching a changed path (by the gitignore-style matcher the checks
// themselves use, an oracle independent of the packet's own matcher) is in the matched section, and every rule that declares neither a
// path nor a tag is listed. No matching rule is ever missing from rules.md.
test('for several diffs no matching rule is ever missing from rules.md', () => {
  const w = world();
  try {
    const diffs = [
      ['src/a.mjs'],
      ['AGENTS.md'],
      ['secrets/deep/down/key.txt'],
      ['certs/nested/server.pem'],
      ['server.pem', 'src/pay/charge.mjs'],
      ['src/pay/deep/refund.mjs', 'AGENTS.md', 'secrets/x'],
      ['docs/notes.md'],
      ['src/payments.mjs', 'AGENTS.md.bak', 'secretsfile'],
    ];
    const active = RULES.filter((r) => r.status !== 'superseded');
    diffs.forEach((changed, i) => {
      w.branch(`feat/prop-${i}`);
      for (const file of changed) w.write(file, `change ${i}\n`);
      w.commit(`feat: diff ${i}`);
      ok(w.cli('1', '--base', 'main', '--out', `out/prop-${i}`));
      const { matched, unscoped } = sections(w.read(`out/prop-${i}`, 'rules.md'));
      for (const r of active) {
        const hit = r.paths && changed.some((c) => matchesAny(c, r.paths));
        if (hit) assert.ok(matched.includes(r.file), `diff ${i} (${changed.join(', ')}): ${r.file} matches and is listed`);
        if (!r.paths && !r.tags) assert.ok(unscoped.includes(r.file), `diff ${i}: ${r.file} declares nothing and is listed`);
        if (r.paths && !hit) assert.ok(![...matched, ...unscoped].includes(r.file), `diff ${i} (${changed.join(', ')}): ${r.file} does not match and is left out`);
      }
      const packet = JSON.parse(w.read(`out/prop-${i}`, 'packet.json'));
      assert.equal(packet.rules.matched.length + packet.rules.unscoped.length + packet.rules.leftOut + packet.rules.inactive, RULES.length, 'every rule is accounted for');
    });
  } finally {
    w.cleanup();
  }
});
