// A shipped skill is read in other projects, which do not have this repo's docs/skills/. A skill may name a
// `docs/skills/<file>.md` only when it is conditional ("when it exists", "if the project has it") or the file is one
// that bootstrap or init writes into the consuming project. Anything else is a procedure the skill must bundle
// beside its SKILL.md and name relatively (the discover skill's meters.md).
import path from 'node:path';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';

// Files `bootstrap` and `go-getter-init` generate in a project (packs, tag vocabulary, role scopes).
export const GENERATED = new Set(['tags.md', 'capabilities.md', 'working-a-change.md', 'product-track-roles.md', 'process-track-roles.md', 'INDEX.md']);
const CONDITIONAL = /\b(exists?|if present|when present|when the project has|if the project has)\b/i;
const REF = /docs\/skills\/(\{[^}]*\}|[A-Za-z0-9._-]+)(?:\.md)?/g;

function files(dir) {
  return readdirSync(dir).sort().flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.md') ? [p] : [];
  });
}

export function skillRefProblems(root) {
  const base = path.join(root, 'src/skills');
  if (!existsSync(base)) return [];
  const problems = [];
  for (const file of files(base)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      for (const m of line.matchAll(REF)) {
        const stem = m[1].replace(/\.+$/, '');
        const name = stem.endsWith('.md') ? stem : `${stem}.md`;
        if (stem.startsWith('{') || GENERATED.has(name) || CONDITIONAL.test(line)) continue;
        problems.push(`${path.relative(root, file)}:${i + 1}: names docs/skills/${name}, which a consuming project does not have; bundle it beside the skill or make the reference conditional`);
      }
    });
  }
  return problems;
}

export default function checkSkillRefs({ root }) {
  const problems = skillRefProblems(root);
  if (problems.length) {
    console.error('check skill-refs:');
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }
  console.log('check skill-refs: ok');
  return 0;
}
