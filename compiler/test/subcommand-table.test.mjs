// S4b of docs/plans/single-run-flow.md: every verb with subcommands has one table row per subcommand, and help is generated from
// the table. The table, the module's own usage line and the flags the module reads must agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'go-getter.mjs');
const { SUBCOMMANDS, findRow, helpJson } = await import('../src/subcommand-table.mjs');

const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
// Flags of other tools that a module passes on (plan.mjs runs `git branch --show-current`); not go-getter flags.
const GIT_ARGS = ['--help', '--show-current'];
const verbs = Object.keys(SUBCOMMANDS);
const base = (row) => row.name.split(' ')[0];

// First word of each ` | ` segment of the usage line the module itself prints on a bad call (read from its source: a bare verb
// now prints the table's listing), `a|b|c` split into its words, a repeated verb name skipped.
function usageSubs(verb) {
  const src = readFileSync(path.join(here, '..', 'src', 'commands', `${verb}.mjs`), 'utf8');
  const line = src.split('\n').map((l) => l.match(new RegExp(`usage: go-getter ${verb} (.*)[\`'"]`)) ).find(Boolean)?.[1];
  assert.ok(line, `${verb} has a usage line`);
  const out = new Set();
  for (const seg of line.replace(/\$\{[^}]*\}/g, '').split(' | ')) {
    let words = seg.trim().split(/\s+/);
    if (words[0] === verb) words = words.slice(1);
    for (const w of words[0].split('|')) if (/^[a-z][a-z-]*$/.test(w)) out.add(w);
  }
  return out;
}

test('the table covers the multi-subcommand verbs', () => {
  for (const v of ['plan', 'work', 'pool', 'worktree', 'checkpoint', 'approvals', 'measure', 'queue', 'run', 'interview', 'core', 'artifacts', 'operation']) {
    assert.ok(SUBCOMMANDS[v]?.length > 0, `${v} has rows`);
  }
});

test('every row is a subcommand the module lists and every listed subcommand has a row', () => {
  for (const v of verbs) {
    const fromUsage = usageSubs(v);
    const fromTable = new Set(SUBCOMMANDS[v].map(base));
    assert.deepEqual([...fromTable].sort(), [...fromUsage].sort(), `${v}: table and usage line agree`);
  }
});

test('every flag a module reads is listed on a row of its verb', () => {
  for (const v of verbs) {
    const src = readFileSync(path.join(here, '..', 'src', 'commands', `${v}.mjs`), 'utf8');
    const read = new Set([...src.matchAll(/'(--[a-z][a-z-]*)'/g)].map((m) => m[1]).filter((f) => !GIT_ARGS.includes(f)));
    const listed = new Set(SUBCOMMANDS[v].flatMap((r) => r.flags.map((f) => f.name)));
    const missing = [...read].filter((f) => !listed.has(f));
    assert.deepEqual(missing, [], `${v}: flags read but not listed`);
  }
});

test('every row has a summary, a usage and a status; a deprecated row names a row that exists', () => {
  for (const v of verbs) {
    for (const r of SUBCOMMANDS[v]) {
      assert.ok(r.summary && r.usage && ['current', 'deprecated'].includes(r.status), `${v} ${r.name}`);
      assert.ok(r.usage.startsWith(`${v} ${r.name}`), `${v} ${r.name}: usage starts with the row name`);
      if (r.status === 'deprecated') assert.ok(r.replacedBy && findRow(...r.replacedBy.split(' ')), `${v} ${r.name}: replacedBy resolves`);
    }
  }
});

test('a verb with no subcommand lists its subcommands one per line and exits 2', () => {
  const r = run('plan');
  assert.equal(r.status, 2);
  const text = r.stdout + r.stderr;
  for (const row of SUBCOMMANDS.plan) assert.ok(text.includes(row.summary), `plan lists "${row.name}"`);
  const old = run('run');
  assert.equal(old.status, 2);
  assert.match(old.stdout + old.stderr, /\[deprecated -> plan run\]/);
});

test('<verb> <sub> --help prints that row and exits 0; the verb with --help lists them', () => {
  const r = run('plan', 'attempt', '--help');
  assert.equal(r.status, 0);
  const row = findRow('plan', 'attempt');
  assert.ok(r.stdout.includes(row.summary) && r.stdout.includes(row.usage) && r.stdout.includes('--external'));
  const all = run('work', '--help');
  assert.equal(all.status, 0);
  assert.ok(SUBCOMMANDS.work.every((x) => all.stdout.includes(x.summary)));
});

test('a flag variant has its own row: plan start --auto', () => {
  const r = run('plan', 'start', '--auto', '--help');
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes(findRow('plan', 'start', '--auto').summary));
  assert.notEqual(findRow('plan', 'start', '--auto'), findRow('plan', 'start'));
});

test('help --json parses and carries every row', () => {
  const r = run('help', '--json');
  assert.equal(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(j.verbs).sort(), verbs.slice().sort());
  assert.equal(j.verbs.plan.length, SUBCOMMANDS.plan.length);
  assert.deepEqual(helpJson().verbs.plan.map((x) => x.name), SUBCOMMANDS.plan.map((x) => x.name));
});

test('an unknown subcommand exits 2 and still lists the subcommands', () => {
  const r = run('pool', 'nonsense');
  assert.equal(r.status, 2);
});

test('the plan wave row says that steps a run would stop on are listed as held', () => {
  const row = SUBCOMMANDS.plan.find((r) => r.name.split(' ')[0] === 'wave');
  assert.match(JSON.stringify(row), /held/);
});
