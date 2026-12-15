// A plan approval belongs to the repository, not to the checkout directory it was made in, and covers what a step bounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { recordApproval, approvalStatus, approvalRefusal, planApprovalsFile, stepHashes } from '../src/plan-approval.mjs';

const step = (n, extra = {}) => `### ${n} Step ${n} — [ ]\nClass: ${extra.class ?? 'implement'} · Needs: ${extra.needs ?? 'none'} · Check: \`true\`\nContext: ${extra.context ?? 'Owner kind: agent. Scope: `src/a/`. Grants: none.'}\nDo: do ${n}.\nDone-when: done ${n}.\n`;
const plan = (...steps) => `# P — plan\n\n**Status legend**: x\n\n${steps.join('\n')}`;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-wt-')));
  const main = path.join(base, 'main');
  mkdirSync(path.join(main, 'docs/plans'), { recursive: true });
  const rel = 'docs/plans/p.md';
  writeFileSync(path.join(main, rel), plan(step(1), step(2)));
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'o'); git(main, 'config', 'user.email', 'o@x');
  git(main, 'add', '-A'); git(main, 'commit', '-qm', 'init');
  const wt = path.join(base, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'b', wt);
  const env = { ...process.env, GO_GETTER_HOME: path.join(base, 'store') };
  const f = (dir) => path.join(dir, rel);
  return { base, main, wt, env, f, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('an approval made in one worktree approves the same plan in another worktree of the repository', () => {
  const s = setup();
  try {
    assert.equal(approvalStatus(s.f(s.wt), s.env).state, 'none');
    recordApproval(s.f(s.wt), { by: 'o', env: s.env });
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'approved');
    assert.equal(approvalStatus(s.f(s.wt), s.env).state, 'approved');
    assert.equal(approvalRefusal(s.f(s.main), s.env), null);
    const projects = Object.keys(JSON.parse(readFileSync(planApprovalsFile(s.env), 'utf8')).projects);
    assert.equal(projects.length, 1, 'one record for the repository');
  } finally { s.cleanup(); }
});

test('a record keyed by a worktree path, made before the repository key, still approves that worktree and its siblings', () => {
  const s = setup();
  try {
    const text = readFileSync(s.f(s.wt), 'utf8');
    const hashes = stepHashes(text, 1);
    mkdirSync(s.env.GO_GETTER_HOME, { recursive: true });
    writeFileSync(planApprovalsFile(s.env), JSON.stringify({ version: 1, projects: { [s.wt]: { 'docs/plans/p.md': { id: 'a1b2c3d4e5f6', steps: Object.keys(hashes), hashes, by: 'o', approvedAt: '2026-12-01' } } } }));
    assert.equal(approvalStatus(s.f(s.wt), s.env).state, 'approved');
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'approved');
    // Dropping a step voids it, whatever the algorithm of the record.
    writeFileSync(s.f(s.main), plan(step(1)));
    assert.deepEqual(approvalStatus(s.f(s.main), s.env).removed, ['2']);
    writeFileSync(s.f(s.main), plan(step(1), step(2)));
    // A record of another repository's worktree path does not approve this plan.
    writeFileSync(planApprovalsFile(s.env), JSON.stringify({ version: 1, projects: { [path.join(s.base, 'elsewhere')]: { 'docs/plans/p.md': { id: 'x', steps: Object.keys(hashes), hashes, by: 'o', approvedAt: '2026-12-01' } } } }));
    assert.equal(approvalStatus(s.f(s.wt), s.env).state, 'none');
  } finally { s.cleanup(); }
});

test('a re-approval retires an old worktree-keyed record: it cannot outvote the new hash', () => {
  const s = setup();
  try {
    const orig = readFileSync(s.f(s.wt), 'utf8');
    const hashes = stepHashes(orig, 1);
    mkdirSync(s.env.GO_GETTER_HOME, { recursive: true });
    writeFileSync(planApprovalsFile(s.env), JSON.stringify({ version: 1, projects: { [s.wt]: { 'docs/plans/p.md': { id: 'a1b2c3d4e5f6', steps: Object.keys(hashes), hashes, by: 'o', approvedAt: '2026-12-01' } } } }));
    recordApproval(s.f(s.wt), { by: 'o', env: s.env });
    writeFileSync(s.f(s.wt), orig.replace('src/a/', 'src/'));
    assert.equal(approvalStatus(s.f(s.wt), s.env).state, 'stale', 'a Scope change is not hidden by the old record');
    writeFileSync(s.f(s.wt), plan(step(1)));
    assert.deepEqual(approvalStatus(s.f(s.wt), s.env).removed, ['2'], 'nor a removed step');
  } finally { s.cleanup(); }
});

test('an entry with no hashes or an unknown algorithm approves nothing', () => {
  const s = setup();
  try {
    const file = s.f(s.main);
    recordApproval(file, { by: 'o', env: s.env });
    const store = JSON.parse(readFileSync(planApprovalsFile(s.env), 'utf8'));
    const [key] = Object.keys(store.projects);
    const entry = store.projects[key]['docs/plans/p.md'];
    for (const bad of [{ ...entry, alg: 3 }, { ...entry, alg: '2' }, { id: entry.id, by: 'o', approvedAt: entry.approvedAt }, { ...entry, hashes: {} }]) {
      store.projects[key]['docs/plans/p.md'] = bad;
      writeFileSync(planApprovalsFile(s.env), JSON.stringify(store));
      assert.equal(approvalStatus(file, s.env).state, 'stale', JSON.stringify(bad).slice(0, 40));
      assert.match(approvalRefusal(file, s.env), /cannot be read/);
    }
  } finally { s.cleanup(); }
});

test('a marker, a Result and a Progress line keep the approval; the fields that bound a step void it and the step is named', () => {
  const s = setup();
  try {
    const file = s.f(s.main);
    const orig = readFileSync(file, 'utf8');
    recordApproval(file, { by: 'o', env: s.env });
    writeFileSync(file, orig.replace('### 1 Step 1 — [ ]', '### 1 Step 1 — [x]') + 'Result 2026-12-15 · done.\n');
    assert.equal(approvalStatus(file, s.env).state, 'approved');
    for (const [what, edited] of [
      ['Scope in Context', orig.replace('src/a/', 'src/')],
      ['Needs', orig.replace('Needs: none', 'Needs: 2')],
      ['Class', orig.replace('Class: implement', 'Class: plan')],
      ['Human', orig.replace('Do: do 1.', 'Human: sign-off\nDo: do 1.')],
      ['Do', orig.replace('Do: do 1.', 'Do: do 1 and 3.')],
      ['Done-when', orig.replace('Done-when: done 1.', 'Done-when: ok.')],
      ['Check', orig.replace('Check: `true`', 'Check: `rm x`')],
    ]) {
      writeFileSync(file, edited);
      const st = approvalStatus(file, s.env);
      assert.equal(st.state, 'stale', what);
      assert.ok(st.changed.length >= 1, what);
      assert.match(approvalRefusal(file, s.env), /approval out of date: step \d changed/, what);
    }
    writeFileSync(file, orig);
    assert.equal(approvalStatus(file, s.env).state, 'approved', 'restoring the text restores the approval');
  } finally { s.cleanup(); }
});

test('of several old worktree-keyed records only the latest approval is read, and the Issue the tooling writes keeps the approval', () => {
  const s = setup();
  try {
    const orig = readFileSync(s.f(s.main), 'utf8');
    const old = stepHashes(orig, 1);
    writeFileSync(s.f(s.main), orig.replace('Do: do 1.', 'Do: do 1 more.'));
    const cur = stepHashes(readFileSync(s.f(s.main), 'utf8'), 1);
    const rec = (hashes, approvedAt) => ({ 'docs/plans/p.md': { id: approvedAt, steps: Object.keys(hashes), hashes, by: 'o', approvedAt } });
    mkdirSync(s.env.GO_GETTER_HOME, { recursive: true });
    writeFileSync(planApprovalsFile(s.env), JSON.stringify({ version: 1, projects: { [s.main]: rec(old, '2026-12-01'), [s.wt]: rec(cur, '2026-12-10') } }));
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'approved', 'the later, narrower approval');
    writeFileSync(s.f(s.main), orig);
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'stale', 'the older text is not approved by the older record');
    recordApproval(s.f(s.main), { by: 'o', env: s.env });
    writeFileSync(s.f(s.main), orig.replace('### 1 Step 1 — [ ]\n', '### 1 Step 1 — [ ]\nIssue: #7\n'));
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'approved', 'an Issue line does not void it');
    for (const line of ['Why: because.', 'Notes: a remark.', 'Progress: halfway.']) {
      writeFileSync(s.f(s.main), orig.replace('Do: do 1.', `${line}\nDo: do 1.`));
      assert.equal(approvalStatus(s.f(s.main), s.env).state, 'approved', line);
    }
    writeFileSync(s.f(s.main), orig.replace('Do: do 1.', 'Budget: 9\nDo: do 1.'));
    assert.equal(approvalStatus(s.f(s.main), s.env).state, 'stale', 'a field that bounds the step voids it');
  } finally { s.cleanup(); }
});

test('removing a step voids the approval and the refusal says which step went; adding one names the new step', () => {
  const s = setup();
  try {
    const file = s.f(s.main);
    const orig = readFileSync(file, 'utf8');
    recordApproval(file, { by: 'o', env: s.env });
    writeFileSync(file, plan(step(1)));
    const st = approvalStatus(file, s.env);
    assert.deepEqual([st.state, st.removed, st.changed], ['stale', ['2'], []]);
    assert.match(approvalRefusal(file, s.env), /step 2 removed/);
    writeFileSync(file, orig + '\n' + step(3));
    assert.match(approvalRefusal(file, s.env), /step 3 changed/);
  } finally { s.cleanup(); }
});
