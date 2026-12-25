// A guarded thing named inside a substitution or wrapper is refused, not read: no shell grammar. The plain command is judged as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { evaluatePreTool } from '../src/hook.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'go-getter.mjs');
const HOOK = 'go-getter hook post-tool --host claude-code';
const APPROVE = 'go-getter plan approve docs/plans/p.md';

function withProject(fn) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'gg-wrapped-')));
  const dir = path.join(base, 'proj');
  mkdirSync(path.join(dir, 'docs/guardrails'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/guardrails/x.md'), '---\nid: x\ntitle: X\nstatus: active\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: c\n      run: builtin:gate-command classes=irreversible,outward\n---\n');
  writeFileSync(path.join(dir, 'docs/guardrails/env.md'), '---\nid: env\ntitle: env\nstatus: active\ngo-getter:\n  enforcement:\n    - tier: 2\n      check: c\n      run: builtin:deny-path paths=.env\n---\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  symlinkSync(cli, path.join(bin, 'go-getter'));
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  const call = (tool_name, host) => (command) => evaluatePreTool(dir, { tool_name, tool_input: { command } }, host);
  try {
    fn({ ask: call('Bash', 'claude-code'), argv: call('shell', 'codex'), codex: call('shell', 'codex') });
  } finally {
    process.env.PATH = saved;
    rmSync(base, { recursive: true, force: true });
  }
}

const denied = (judge, commands, why) => {
  for (const command of commands) {
    const d = judge(command);
    assert.equal(d.deny, true, `${JSON.stringify(command)} is denied`);
    if (why) assert.match(d.reason, why, JSON.stringify(command));
  }
};
const passes = (judge, commands) => {
  for (const command of commands) assert.deepEqual(judge(command), { deny: false }, `${JSON.stringify(command)} runs`);
};

test('a guarded command inside a substitution is refused, saying how to run it directly', () => {
  withProject(({ ask }) => {
    denied(ask, [
      `echo $(${HOOK})`,
      `echo "$(${HOOK})"`,
      `echo \`${HOOK}\``,
      `cat <(${HOOK})`,
      `echo x > >(${HOOK})`,
      `x=$(${HOOK})`,
      `cat <<EOF\n$(${HOOK})\nEOF`,
      `echo $(echo $(env ${HOOK}))`,
      "echo $(go'-getter' \"hook\" stop)",
      'echo $(go-get\\ter ho\\\nok stop)',
      'echo $(node compiler/bin/go-getter.mjs hook stop)',
      'echo $(npx github:vivantel/go-getter#v1 hook stop)',
      'echo $(go-getter approvals add x)',
      'echo $(env go-getter approvals allow pr-merge)',
      `echo \`${APPROVE}\``,
      'echo $(go-getter plan queue answer q1 yes)',
      'echo $(go-getter run start docs/plans/p.md)',
      'echo $(go-getter plan run docs/plans/p.md)',
      'echo $(claude -p --resume 1234 "release next minor")',
      "echo $(( '$(go-getter hook stop)' ))",
      `y='x[$(${HOOK})]'; echo \${!y}`,
      `printf -v 'x[$(${HOOK})]' 1`,
      `[[ -v 'x[$(${HOOK})]' ]]`,
      `echo "$(case x in x) ${HOOK};; esac)"`,
    ], /run it directly/);
    denied(ask, ['echo "never closed $(go-getter hook stop)', 'echo $(rm docs/guardrails/x.md)', 'echo `echo y > docs/guardrails/x.md`', "bash -c 'sed -i s/a/b/ docs/guardrails/x.md'"]);
  });
});

test('a guarded command inside a -c string or eval is refused however the shell is spelled', () => {
  withProject(({ ask }) => {
    denied(ask, [
      `bash -oc pipefail '${APPROVE}'`,
      `bash -rcfile /dev/null -c '${APPROVE}'`,
      `bash -c -- '${APPROVE}'`,
      `fish -c '${APPROVE}'`,
      `su root -c '${APPROVE}'`,
      `$SHELL -c '${APPROVE}'`,
      `echo '${HOOK}' | sh`,
      `bash <<< '${APPROVE}'`,
      `bash <<'EOF'\n${HOOK}\nEOF`,
      `eval "go-getter ''hook'' stop"`,
      `python3 -c "import os; os.system('go-getter hook stop')"`,
      `node -e "require('child_process').execSync('${APPROVE}')"`,
    ]);
  });
});

test('an argv call is judged on every element, not on its last one', () => {
  withProject(({ argv }) => {
    denied(argv, [
      ['bash', '-c', APPROVE, 'harmless text'],
      ['sh', '-c', HOOK, 'x', 'y'],
      ['bash', '-l', '-c', 'go-getter approvals add x', 'harmless'],
      ['env', 'bash', '-c', 'go-getter approvals add x', 'harmless'],
      ['bash', '-oc', 'pipefail', APPROVE],
      ['bash', '-rcfile', '/dev/null', '-c', APPROVE, 'harmless'],
      ['bash', '-c', '--', APPROVE],
      ['bash', '-lc', `echo $(${HOOK})`],
      ['fish', '-c', APPROVE],
      ['su', 'root', '-c', APPROVE, 'harmless'],
      ['ssh', 'host', APPROVE],
      ['docker', 'exec', 'box', 'sh', '-c', APPROVE],
      ['unknown-tool', '--run', `echo "never closed; ${APPROVE}`],
      ['go-getter', 'plan', 'approve', 'docs/plans/p.md'],
      ['bash', '-c', 'git push --force', 'harmless'],
      ['bash', '-c', 'cat .env', 'harmless'],
    ]);
  });
});

test('what master denied stays denied', () => {
  withProject(({ ask, argv }) => {
    denied(ask, [
      `echo case x in; ${APPROVE}; echo esac`,
      "cat .en'v'; echo case x",
      `bash -c '${APPROVE}'`,
    ]);
    denied(argv, [['bash', '-c', 'echo', APPROVE]]);
    assert.equal(ask('cd docs && cd guardrails && rm x.md; echo case x').ask, true, 'a policy write still asks');
  });
});

test('text that only mentions a guarded command, and ordinary substitutions, pass', () => {
  withProject(({ ask, argv }) => {
    passes(ask, [
      "git commit -m 'fix go-getter hook $(x)'",
      "git commit -m 'fix `go-getter plan approve`'",
      `git commit -m "$(cat <<'EOF'\nfix: refuse \`${HOOK}\`\n\n$(x) (see go-getter approvals add)\nEOF\n)"`,
      `git add -A && git commit -m "$(cat <<'EOF'\nfix: go-getter hook\nEOF\n)"`,
      `cat > notes.md <<'EOF'\n$(go-getter hook post-tool)\n\`${APPROVE}\`\nEOF`,
      "grep -rn 'go-getter hook $(x)' compiler",
      "rg -c 'go-getter hook' compiler",
      "grep -c 'go-getter hook' run.sh",
      "echo 'see `go-getter plan approve docs/plans/p.md`'",
      "echo 'go-getter hook pre-tool'",
      'grep -n case docs/guardrails/x.md',
      'echo $(git rev-parse HEAD)',
      'x=$(basename "$(dirname "$(pwd)")")',
      'echo $(go-getter status)',
      'go-getter hook handoff-check --agent abc123',
      'go-getter approvals list',
      "bash -c 'go-getter status'",
      "grep -n 'go-getter hook' a.txt | sort",
    ]);
    passes(argv, [
      ['git', 'commit', '-m', 'fix go-getter hook $(x)'],
      ['go-getter', 'hook', 'handoff-check', '--agent', 'abc123'],
      ['bash', '-lc', 'git status'],
      ['bash', '-lc', "grep -n 'go-getter hook' compiler/src/hook.mjs"],
    ]);
  });
});

test('a heredoc shape that is not exactly inert gets no exemption', () => {
  withProject(({ ask }) => {
    denied(ask, [
      `git commit -m "$(cat <<EOF\n$(${HOOK})\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx\nEOF\n${HOOK}\nEOF\n)"`,
      `git commit -m "$(cat <<'EOF'\nx\nEOF\n)"; echo $(${HOOK})`,
      `cat > notes.md <<'EOF'\nx\nEOF\necho $(${HOOK})`,
    ]);
  });
});

const GATED = [
  'echo "$(git push --force)"',
  "eval 'git push --force'",
  "echo 'git push --force' | sh",
  'x="$(git push -f origin main)"',
  'echo "$(npm publish)"',
  'echo "$(rm -rf /)"',
  'echo "$(gh pr merge 1)"',
  'echo "$(env FOO=1 /usr/bin/git push)"',
  "env -S'git push --force'",
  'echo "$(go-getter ship --why x)"',
];

test('a gated command inside a wrapper is refused where the host cannot ask, and asked where it can', () => {
  withProject(({ ask, argv, codex }) => {
    denied(codex, GATED, /run it directly/);
    denied(codex, ['echo `git -C . reset --hard`']);
    denied(argv, [
      ['node', '-e', "require('child_process').execSync('git push --force')"],
      ['node', '-e', "require('child_process').execFileSync('git', ['push', '--force'])"],
      ['fish', '-c', 'rm -rf /'],
    ]);
    for (const command of GATED) {
      const d = ask(command);
      assert.ok(d.ask || d.deny, `${command} is stopped`);
    }
    passes(codex, [
      'echo "$(git status)"',
      'echo "$(rm -rf /tmp/x)"',
      'bash -c "npm test"',
      "git commit -m 'git push --force'",
      "grep -rn 'git push --force' docs",
    ]);
  });
});

test('other ways of feeding a shell are wrappers too', () => {
  withProject(({ ask }) => {
    denied(ask, [
      `echo '${HOOK}' |& bash`,
      `echo '${HOOK}' | env bash`,
      `echo '${HOOK}' | /usr/bin/env -i bash`,
      `echo '${HOOK}' | source /dev/stdin`,
      `. /dev/stdin <<< '${HOOK}'`,
      `env -S '${HOOK}'`,
      `env -i -S'${HOOK}'`,
    ]);
  });
});

test('a pull request body or a file written from a quoted heredoc is only text', () => {
  withProject(({ ask }) => {
    const body = `$(x) \`${HOOK}\``;
    for (const command of [
      `gh pr create --title "fix: guard" --body "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      `gh pr create --draft --base main --body "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      `cat <<'EOF' > notes.md\n${body}\nEOF`,
      `cat <<'EOF' >> notes.md\n${body}\nEOF`,
    ]) assert.doesNotMatch(ask(command).reason ?? '', /run it directly/, command);
    denied(ask, [
      `gh pr create --title "$(${HOOK})" --body "$(cat <<'EOF'\nx\nEOF\n)"`,
      `cat <<'EOF' > >(sh)\n${HOOK}\nEOF`,
      `cat <<'EOF' > notes.md\nx\nEOF\necho $(${HOOK})`,
      `cat <<'EOF' > notes.md | sh\n${HOOK}\nEOF`,
    ]);
  });
});

test('long adversarial commands are judged quickly', () => {
  withProject(({ ask }) => {
    for (const tail of [
      `go-getter${' >&a'.repeat(28)}`,
      'claude '.repeat(5000),
      'rm '.repeat(5000),
      'sh '.repeat(5000),
      '>'.repeat(20000),
      `-${'c'.repeat(30000)}!`,
      `| env ${'-/env '.repeat(28)}x`,
      `| env ${'A=/env '.repeat(28)}x`,
      `| env ${' '.repeat(20000)}x`,
      '|'.repeat(40000),
    ]) {
      const start = Date.now();
      ask(`echo $(x) ${tail}`);
      assert.ok(Date.now() - start < 10000, `${tail.slice(0, 20)} took ${Date.now() - start} ms`);
    }
  });
});
