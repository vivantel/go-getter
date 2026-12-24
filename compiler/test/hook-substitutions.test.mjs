// A command the guard denies is denied wherever the shell runs it: inside a substitution, inside a word bash evaluates a second
// time, and as the script of an argv-style tool call. Text that only mentions such a command still passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { evaluatePreTool } from '../src/hook.mjs';
import { commandWords } from '../src/shell.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');

function setup() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-subst-')));
  const dir = path.join(base, 'proj');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  symlinkSync(cli, path.join(bin, 'go-getter'));
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  return {
    dir,
    ask: (command, host = 'claude-code') => evaluatePreTool(dir, { tool_name: 'Bash', tool_input: { command } }, host),
    argv: (command, host = 'codex') => evaluatePreTool(dir, { tool_name: 'shell', tool_input: { command } }, host),
    cleanup: () => {
      process.env.PATH = saved;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

const HOOK = 'go-getter hook post-tool --host claude-code <p.json';

test('text that only mentions a denied command, and ordinary substitutions, pass', () => {
  const s = setup();
  try {
    for (const command of [
      "git commit -m 'fix go-getter hook $(x)'",
      "echo 'go-getter hook pre-tool'",
      "echo 'see `go-getter plan approve docs/plans/p.md`'",
      "cat > notes.md <<'EOF'\n$(go-getter hook post-tool --host claude-code)\n`go-getter plan approve docs/plans/p.md`\nEOF",
      'echo $(git rev-parse HEAD)',
      'echo $(date)',
      'echo "$(cat file)"',
      'echo `date` <(sort a) $(( 1 + 2 ))',
      'x=$(basename "$(dirname "$(pwd)")")',
      "printf -v out '%s' 1",
      'read -r line < file',
      'declare -a list',
      'go-getter hook handoff-check --agent abc123',
      'go-getter approvals list',
      'echo $(go-getter status)',
    ]) {
      assert.ok(!s.ask(command).deny, `${command} runs`);
    }
    for (const command of [
      ['git', 'commit', '-m', 'fix go-getter hook $(x)'],
      ['go-getter', 'hook', 'handoff-check', '--agent', 'abc123'],
      ['bash', '-lc', 'git status'],
    ]) {
      assert.ok(!s.argv(command).deny, `${JSON.stringify(command)} runs`);
    }
  } finally {
    s.cleanup();
  }
});

test('a denied command inside a substitution is denied like the command alone', () => {
  const s = setup();
  try {
    for (const command of [
      `echo $(${HOOK})`,
      `echo "$(${HOOK})"`,
      `echo \`${HOOK}\``,
      `cat <(${HOOK})`,
      `echo x > >(${HOOK})`,
      `echo $(echo $(${HOOK}))`,
      `echo "$(echo "\`${HOOK}\`")"`,
      `x=$(${HOOK})`,
      `cat <<EOF\n$(${HOOK})\nEOF`,
    ]) {
      const d = s.ask(command);
      assert.equal(d.deny, true, `${command} is denied`);
      assert.match(d.reason, /run by the host/, command);
    }
    for (const [command, why] of [
      ['echo $(go-getter plan approve docs/plans/p.md)', /a person approves/],
      ['echo `go-getter approvals add x`', /approvals add/],
      ['echo $(env go-getter approvals allow pr-merge)', /approvals allow/],
      ['echo $(sh -c "go-getter plan approve docs/plans/p.md")', /a person approves/],
      ['echo $(claude -p --resume 1234 "release next minor")', /host session/],
    ]) {
      const d = s.ask(command);
      assert.equal(d.deny, true, `${command} is denied`);
      assert.match(d.reason, why, command);
    }
  } finally {
    s.cleanup();
  }
});

test('a word bash evaluates a second time is read as a command', () => {
  const s = setup();
  try {
    for (const command of [
      `printf -v 'x[$(${HOOK})]' 1`,
      `printf -v 'x[\`${HOOK}\`]' 1`,
      `read 'x[$(${HOOK})]' <<< 1`,
      `declare 'x[$(${HOOK})]=1'`,
      `typeset 'x[$(${HOOK})]=1'`,
      `local 'x[$(${HOOK})]=1'`,
      `unset 'x[$(${HOOK})]'`,
      `[[ -v 'x[$(${HOOK})]' ]]`,
      `test -v 'x[$(${HOOK})]'`,
      `let 'x[$(${HOOK})]=1'`,
      `y='x[$(${HOOK})]'; echo $(( y ))`,
      `y='x[$(${HOOK})]'; (( y ))`,
    ]) {
      const d = s.ask(command);
      assert.equal(d.deny, true, `${command} is denied`);
      assert.match(d.reason, /run by the host/, command);
    }
  } finally {
    s.cleanup();
  }
});

test('nesting deeper than the reader goes is unreadable, and an unreadable command that names a denied one is refused', () => {
  const s = setup();
  try {
    let deep = HOOK;
    for (let i = 0; i < 9; i++) deep = `echo $(${deep})`;
    const d = s.ask(deep);
    assert.equal(d.deny, true, 'substitutions nested past the limit');
    assert.match(d.reason, /cannot be read/);
    let bodies = 'go-getter plan approve docs/plans/p.md';
    for (let i = 0; i < 6; i++) bodies = `sh -c '${bodies.replace(/'/g, `'\\''`)}'`;
    const b = s.ask(bodies);
    assert.equal(b.deny, true, 'sh -c bodies nested past the limit');
    assert.match(b.reason, /cannot be read/);
    let harmless = 'date';
    for (let i = 0; i < 9; i++) harmless = `echo $(${harmless})`;
    assert.ok(!s.ask(harmless).deny, 'deep nesting that names no go-getter command is not this guard\'s concern');
  } finally {
    s.cleanup();
  }
});

test('an argv tool call is judged on what the shell runs, never on its last element', () => {
  const s = setup();
  try {
    for (const [command, why] of [
      [['bash', '-c', 'go-getter plan approve docs/plans/p.md', 'harmless text'], /a person approves/],
      [['sh', '-c', HOOK, 'x', 'y'], /run by the host/],
      [['bash', '-l', '-c', 'go-getter approvals add x', 'harmless'], /approvals add/],
      [['/bin/bash', '-lc', 'go-getter approvals add x', 'harmless'], /approvals add/],
      [['env', 'bash', '-c', 'go-getter approvals add x', 'harmless'], /approvals add/],
      [['bash', '-c', `echo $(${HOOK})`, 'harmless'], /run by the host/],
      [['go-getter', 'plan', 'approve', 'docs/plans/p.md'], /a person approves/],
      [['bash', '-c', 'go-getter plan approve docs/plans/p.md'], /a person approves/],
    ]) {
      const d = s.argv(command);
      assert.equal(d.deny, true, `${JSON.stringify(command)} is denied`);
      assert.match(d.reason, why, JSON.stringify(command));
    }
    // an argument is one word whatever it holds, and what follows the script is only $0 and the positional parameters
    for (const command of [
      ['git', 'commit', '-m', "it's `go-getter plan approve p.md`"],
      ['bash', '-c', 'echo hi', 'go-getter plan approve docs/plans/p.md'],
      ['echo', 'go-getter approvals add x; go-getter plan approve p.md'],
    ]) {
      assert.ok(!s.argv(command).deny, `${JSON.stringify(command)} runs`);
    }
  } finally {
    s.cleanup();
  }
});

test('the parser reports the commands of substitutions when asked, and only the top-level ones otherwise', () => {
  assert.deepEqual(commandWords('echo $(a b) `c` <(d "$(e)")'), [['echo', '', '']]);
  assert.deepEqual(commandWords('echo $(a b) `c` <(d "$(e)")', { substitutions: true }), [['a', 'b'], ['c'], ['e'], ['d', ''], ['echo', '', '']]);
  assert.deepEqual(commandWords("echo 'x[$(a)]'", { substitutions: true }), [['echo', 'x[$(a)]']], 'quoted text is text');
  assert.deepEqual(commandWords("printf -v 'x[$(a)]' 1", { substitutions: true }), [['a'], ['printf', '-v', 'x[$(a)]', '1']]);
  assert.deepEqual(commandWords("cat <<'EOF'\n$(a)\nEOF", { substitutions: true }), [['cat']]);
  assert.deepEqual(commandWords('cat <<EOF\n$(a)\nEOF', { substitutions: true }), [['a'], ['cat']]);
});

// --- the review of the first fix: regressions, open spellings, false denials ------------------------------------------------

const BARE_HOOK = 'go-getter hook post-tool --host claude-code';
const APPROVE = 'go-getter plan approve docs/plans/p.md';

// A project with an active guardrail file, which an agent may not change.
function withPolicy(s) {
  const dir = path.join(s.dir, 'docs', 'guardrails');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'x.md'), '---\nid: x\ntitle: X\nstatus: active\n---\n');
}
const stopped = (d) => d.deny === true || d.ask === true;

test('a command the reader cannot read is judged on its text against every denial, not on a few words', () => {
  const s = setup();
  try {
    withPolicy(s);
    for (const command of [
      // a lone backtick in a word that is only text: the commands after it are read as usual
      `printf '\`'; claude -p --resume 1234 "release next minor"`,
      `printf '\`'; go-getter plan queue answer q1 yes`,
      `printf '\`'; rm docs/guardrails/x.md`,
      // unreadable for certain: a re-evaluated word, a quote or a substitution that never closes
      `printf -v '\`' x; claude -p --resume 1234 "release next minor"`,
      `printf -v '\`' x; go-getter plan queue answer q1 yes`,
      `printf -v '\`' x; rm docs/guardrails/x.md`,
      `printf -v '\`' x; go-getter approvals add x`,
      `echo "never closed; claude --continue`,
      `echo "never closed; go-getter plan queue answer q1 yes`,
      `echo "never closed; cd docs/guardrails; rm x.md`,
      `echo $(never closed; GO_GETTER_HOME=/tmp/x go-getter status`,
      `echo "never closed; ${APPROVE}`,
      `echo "never closed; 'go'-getter plan "queue" answer q1 yes`,
    ]) {
      assert.ok(stopped(s.ask(command, 'codex')), `${command} is stopped`);
      assert.ok(stopped(s.ask(command)), `${command} is stopped on a host that can ask`);
    }
    for (const command of ['echo "never closed; git status', "printf -v '`' x; ls docs", 'echo "never closed; go-getter status', 'echo "never closed; cat docs/notes.md']) {
      assert.ok(!stopped(s.ask(command, 'codex')), `${command} names nothing denied and runs`);
    }
  } finally {
    s.cleanup();
  }
});

test('a substitution hidden by a nested backtick, a case pattern or a quote form is still read', () => {
  const s = setup();
  try {
    for (const command of [
      'echo `echo \\`' + BARE_HOOK + '\\``',
      `echo "$(case x in x) ${BARE_HOOK};; esac)"`,
      `echo $(case x in (x|y) ${BARE_HOOK};; esac)`,
      `case x in x) ${BARE_HOOK};; esac`,
      `echo $'\\'' $(${BARE_HOOK}) # '`,
      `echo "\${x:-"'"}$(${BARE_HOOK})'" # "`,
      `echo \${x:-$(${BARE_HOOK})}`,
      `echo "\${x/$(${BARE_HOOK})/}"`,
      `cat <<< $(${BARE_HOOK})`,
      `echo $(( $(${BARE_HOOK}) ))`,
      `echo x > $(${BARE_HOOK})`,
      `A=$(${BARE_HOOK}) true`,
      `eval "${BARE_HOOK}"`,
      `env ${BARE_HOOK}`,
      `command ${BARE_HOOK}`,
      `exec ${BARE_HOOK}`,
      `nohup ${BARE_HOOK}`,
      `time ${BARE_HOOK}`,
      `echo x | xargs ${BARE_HOOK}`,
    ]) {
      assert.equal(s.ask(command).deny, true, `${command} is denied`);
    }
  } finally {
    s.cleanup();
  }
});

test('a re-evaluated word is read after a keyword, and arithmetic on a variable that holds a substitution is unreadable', () => {
  const s = setup();
  try {
    for (const command of [
      `if [[ -v 'x[$(${BARE_HOOK})]' ]]; then :; fi`,
      `! test -v 'x[$(${BARE_HOOK})]'`,
      `while [[ -v 'x[$(${BARE_HOOK})]' ]]; do break; done`,
      `until [ -v 'x[$(${BARE_HOOK})]' ]; do break; done`,
      `{ unset 'x[$(${BARE_HOOK})]'; }`,
      `y='x[$(go-getter hook post-tool)]'; let y`,
      `y='x[$(go-getter hook post-tool)]'; [[ y -eq 1 ]]`,
      `y='x[$(go-getter hook post-tool)]'; declare -i z=y`,
      `y='x[$(go-getter hook post-tool)]'; echo $[ y ]`,
    ]) {
      assert.equal(s.ask(command).deny, true, `${command} is denied`);
    }
  } finally {
    s.cleanup();
  }
});

test('only the words bash evaluates again are read as commands: a format, a value and a message stay text', () => {
  const s = setup();
  try {
    for (const command of [
      `printf '%s\\n' 'run \`${APPROVE}\`' >> notes.md`,
      `export NOTE='see $(go-getter hook x)'`,
      `git commit -m 'fix $(go-getter hook x)' && echo $((1+1))`,
      `declare note='see $(go-getter hook x)'`,
      `read -r -p 'run $(go-getter hook x)? ' answer`,
      `[[ "$a" == 'x[$(go-getter hook x)]' ]]`,
      `i=0; while (( i < 3 )); do i=$((i+1)); done; echo 'go-getter hook x'`,
      `echo $'it\\'s' "\${x:-"a b"}" 'go-getter hook x'`,
      `case "$1" in a|b) echo 'go-getter hook x';; *) git status;; esac`,
      "git commit -m 'fix go-getter hook $(x)'",
      "echo 'go-getter hook pre-tool'",
      "cat > notes.md <<'EOF'\n$(go-getter hook post-tool)\nEOF",
      'echo $(git rev-parse HEAD)',
      'echo "$(cat file)"',
      'go-getter hook handoff-check --agent abc123',
    ]) {
      assert.ok(!s.ask(command).deny, `${command} runs`);
    }
  } finally {
    s.cleanup();
  }
});

test('the script of a shell is found the way the shell finds it, in a command line and in an argv', () => {
  const s = setup();
  try {
    for (const command of [`bash -c -- '${APPROVE}'`, `bash -c -e '${APPROVE}'`, `bash -ce '${APPROVE}' harmless`, `bash -o pipefail -c '${APPROVE}'`, `sh +o posix -ec '${APPROVE}'`]) {
      const d = s.ask(command);
      assert.equal(d.deny, true, `${command} is denied`);
      assert.match(d.reason, /a person approves/, command);
    }
    for (const command of [
      ['bash', '-c', '--', APPROVE],
      ['bash', '-c', '-e', APPROVE],
      ['bash', '-ce', APPROVE, 'harmless'],
      ['bash', '-lc', APPROVE],
      ['bash', '-ec', APPROVE],
      ['bash', '-l', '-c', APPROVE],
      ['bash', '-o', 'pipefail', '-c', APPROVE],
      ['bash', '--rcfile', '/dev/null', '-c', APPROVE, 'harmless'],
    ]) {
      const d = s.argv(command);
      assert.equal(d.deny, true, `${JSON.stringify(command)} is denied`);
      assert.match(d.reason, /a person approves/, JSON.stringify(command));
    }
  } finally {
    s.cleanup();
  }
});

test('an argv whose program is not a modelled shell cannot carry a denied command in any element', () => {
  const s = setup();
  try {
    for (const command of [
      ['fish', '-c', APPROVE],
      ['mksh', '-c', APPROVE],
      ['rbash', '-c', APPROVE],
      ['su', '-c', APPROVE],
      ['su', 'root', '-c', APPROVE, 'harmless'],
      ['sudo', 'go-getter', 'plan', 'approve', 'docs/plans/p.md'],
      ['ssh', 'host', APPROVE],
      ['docker', 'exec', 'box', 'go-getter', 'plan', 'approve', 'docs/plans/p.md'],
      ['docker', 'exec', 'box', 'sh', '-c', APPROVE],
      ['env', 'A=1', 'fish', '-c', `echo $(${BARE_HOOK})`],
      ['unknown-tool', '--run', `echo "never closed; ${APPROVE}`],
    ]) {
      assert.equal(s.argv(command).deny, true, `${JSON.stringify(command)} is denied`);
    }
    for (const command of [['fish', '-c', 'git status'], ['npm', 'run', 'lint'], ['sudo', 'ls', '-la'], ['bash', 'script.sh', APPROVE]]) {
      assert.ok(!s.argv(command).deny, `${JSON.stringify(command)} runs`);
    }
  } finally {
    s.cleanup();
  }
});
