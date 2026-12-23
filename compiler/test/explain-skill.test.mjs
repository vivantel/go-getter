// The explain skill's contract is in its text (no model runs here): scope, recording, order, one re-scan,
// nothing open, and one shared ask protocol that the three asking skills reference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const explain = read('src/skills/explain/SKILL.md');

test('explain asks only decisions stated in the conversation and never invents one', () => {
  assert.match(explain, /in this conversation/i);
  assert.match(explain, /do not search the knowledge base/i);
  assert.match(explain, /No open decisions in this conversation/);
  assert.match(explain, /never invent a decision/i);
  assert.match(explain, /free text/i, 'an answer in free text counts as answered');
});

test('explain orders by dependency, batches in waves and re-scans once', () => {
  assert.match(explain, /dependencies first/i);
  assert.match(explain, /at most four questions per call/i);
  assert.match(explain, /once more/i);
  assert.match(explain, /no third pass/i);
});

test('explain leaves recording to judgment, carries out the instructions, stopping before gated actions', () => {
  assert.doesNotMatch(explain, /write nothing|do not record the choices/i);
  assert.match(explain, /you decide whether and where/i);
  assert.match(explain, /neither bars recording here nor requires it/i);
  assert.match(explain, /create no file just to hold the answers/i);
  assert.match(explain, /\*\*Carry out\*\*/);
  assert.match(explain, /only before an action that is irreversible or outward-facing/i);
  assert.match(explain, /where it was recorded/i);
});

test('clarify, explain and run-plan all read the one ask protocol, and it holds the option rules', () => {
  for (const name of ['clarify', 'explain', 'run-plan']) {
    assert.match(read(`src/skills/${name}/SKILL.md`), /\.\.\/\.\.\/shared\/ask-protocol\.md/, `${name} references it`);
  }
  const protocol = read('src/shared/ask-protocol.md');
  for (const rule of [/Cap at 4 total/, /\(Recommended\)/, /built-in "Other"/, /asked openly/]) assert.match(protocol, rule);
  assert.doesNotMatch(read('src/skills/clarify/SKILL.md'), /Cap at 4 total/, 'the rules live once');
});
