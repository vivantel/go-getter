// Agent definitions (plan 5.2, decision 0014): the roster decision's `go-getter.roles` compiled to each host's native agent format.
// Role data lives in adopted orchestration decisions (decision 0007); this module only renders it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readArtifacts } from './artifacts.mjs';
import { loadCapabilities } from './capabilities.mjs';
import { compiledDefault } from './routing/policy.mjs';
import { AGENT_MARKER, roleBody } from './hosts/agent-format.mjs';
import { hostOp } from './hosts/registry.mjs';
import { briefHead, REVIEW_FORMAT } from './runs/brief-format.mjs';

export { AGENT_MARKER, roleBody };

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The head of a delegation brief (Read, Budget, Stop-if, Return), from the one place `plan brief` builds it. A plan's path is the only
// part of the head that differs between plans, so here it is a phrase that points at the brief's tail, which names the plan. A role
// that writes carries the head in its definition, so the parent sends it the tail only and every such agent starts from the same bytes.
export const BRIEF_PLAN = 'the plan your brief names';
export const BRIEF_HEAD = briefHead(BRIEF_PLAN);
// Where an agent finds the file the head's Read line names: beside the installed skills, or in a checkout of go-getter itself.
export const DELEGATION_PATH = 'delegation.md is `shared/delegation.md` beside the `skills` directory that holds `run-plan` (in the go-getter repository, `src/shared/delegation.md`).';
const withBriefHead = (role) => (role.access === 'write' ? { ...role, note: [role.note, `Every brief you get starts with these lines, sent or not:\n\n${BRIEF_HEAD}\n\n${DELEGATION_PATH}`].filter(Boolean).join('\n\n') } : role);
// A role that holds the head returns what its Return line says; the roster's general reply format would be a second one. A read-only
// reviewer is checked by the stop hook for the review format (handoff.mjs `contractOf`), so its definition asks for that one: its
// evidence is each finding's file:line.
const rosterFor = (roster, role) => {
  if (role.access === 'write') return { ...roster, handoff: null };
  return role['task-class'] === 'review' ? { ...roster, handoff: `${REVIEW_FORMAT}; the file:line is the evidence of a finding.` } : roster;
};

// The adopted orchestration data: roles with access overrides and the shared contract text.
export function readRoster(project) {
  const decisions = readArtifacts(project, ['decisions']).filter((d) => d.data.status === 'active' && String(d.data['go-getter']?.['generated-by'] ?? '').startsWith('orchestration@'));
  const roster = decisions.find((d) => d.data['go-getter'].roles);
  if (!roster) return null;
  const merged = (key) => Object.assign({}, ...decisions.map((d) => d.data['go-getter'][key] ?? {}));
  const text = (key) => decisions.map((d) => d.data['go-getter'][key]).find(Boolean) ?? null;
  const access = merged('role-access');
  const notes = merged('role-notes');
  return {
    decision: roster.id,
    roles: roster.data['go-getter'].roles.map((r) => ({ ...r, access: access[r.id] ?? r.access, note: notes[r.id] ?? null })),
    handoff: text('handoff'),
    escalation: text('escalation'),
  };
}

// {path: {content}} for every role on every host that has native agents.
export function agentOutputs(project, hosts, caps = loadCapabilities(PACKAGE_ROOT)) {
  const roster = readRoster(project);
  const out = {};
  if (!roster) return out;
  for (const host of hosts) {
    const agents = caps[host]?.agents;
    if (!agents) continue;
    for (const role of roster.roles.map(withBriefHead)) {
      const route = agents.model ? compiledDefault(project, host, role, { effortControl: agents.effort }) : null;
      const file = hostOp(host, 'agent', { roster: rosterFor(roster, role), role, route, capabilities: { agents } });
      if (file.missing) continue;
      out[`${agents.dir}/${role.id}${agents.extension}`] = { content: file.content };
    }
  }
  return out;
}

// Generated agent files in `hosts`' agent dirs that the current roster no longer produces.
export function staleAgentFiles(project, hosts, planned, caps = loadCapabilities(PACKAGE_ROOT)) {
  const stale = [];
  for (const host of hosts) {
    const agents = caps[host]?.agents;
    const dir = agents && path.join(project, agents.dir);
    if (!dir || !existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const rel = `${agents.dir}/${name}`;
      if (name.endsWith(agents.extension) && !(rel in planned) && readFileSync(path.join(dir, name), 'utf8').includes(AGENT_MARKER)) stale.push(rel);
    }
  }
  return stale;
}
