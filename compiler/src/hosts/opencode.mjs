// OpenCode host adapter (plan host-adapters H3). OpenCode documents no way for a plugin to replace tool output (fact 0005),
// so it has no `respondPostTool`.
//
// Its headless operations (runs/drive.mjs) follow `opencode run` of v2.2.5, read in its source (packages/cli/src/run/):
// - the prompt goes on stdin, since an argument with a space in it is sent wrapped in quotes;
// - the directory is `$PWD`, which the driver sets;
// - without `--auto` a permission it would ask about is refused and the run goes on;
// - `--standalone` starts a private server, so the config in this process's environment is the one that applies;
// - there is no flag to add to the system prompt, so a shared layer leads the prompt and is not reported as cached;
// - the cache lifetime is a provider setting and defaults to the short one, so there is nothing to ask for;
// - tokens and cost come per step (`step_finish`), with no total; a subagent's are not in the stream, so none is allowed.
import { forkAdapter } from './fork-base.mjs';

const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const rule = (action, effect) => ({ action, resource: '*', effect });
// A reviewer may read and search and nothing else (MCP and `execute` included); a worker may not delegate, since a subagent's tokens
// are not in the stream.
const READ_ONLY = [rule('*', 'deny'), ...['read', 'grep', 'glob'].map((a) => rule(a, 'allow'))];
const NO_SUBAGENT = [rule('subagent', 'deny')];
// The caller's inline config with these rules after its own, for every agent and for the session's one, so that no rule of the user's
// overrides them.
// `base` is that config, or null when the caller's cannot be read: it is never dropped silently.
const inlineConfig = (text) => {
  const config = text?.trim() ? parse(text) : {};
  return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
};
function configWith(config, role, rules) {
  const agent = config.agents?.[role] ?? {};
  return JSON.stringify({ ...config, permissions: [...(config.permissions ?? []), ...rules], agents: { ...config.agents, [role]: { ...agent, permissions: [...(agent.permissions ?? []), ...rules] } } });
}
const without = (args, flag) => args.filter((a, i) => a !== flag && !a.startsWith(`${flag}=`) && args[i - 1] !== flag);

const headless = {
  agentFile: ({ role }) => ({ file: `.opencode/agents/${role}.md` }),

  headlessSession({ role, roleDefined = false, prompt, shared = '', readOnly = false, extraArgs = [], route = {}, forceModel = false, env = {} }) {
    if (forceModel) extraArgs = without(without(extraArgs, '--model'), '-m');
    const named = extraArgs.some((a) => a === '-m' || a === '--model' || a.startsWith('--model='));
    const base = inlineConfig(env.OPENCODE_CONFIG_CONTENT);
    if (!base) return { refused: 'OPENCODE_CONFIG_CONTENT is not a JSON object, so the rules of a session cannot be added to it; write it as plain JSON (no comments) or unset it' };
    return {
      command: 'opencode',
      // A title of its own, so that no model call is spent on naming the session.
      args: ['run', '--standalone', '--format', 'json', '--title', `go-getter drive: ${role}`, ...(roleDefined ? ['--agent', role] : []),
        ...(route.model && !named ? ['--model', `${route.provider}/${route.model}`] : []),
        ...(readOnly ? extraArgs.filter((a) => a !== '--auto') : extraArgs)],
      stdin: shared ? `${shared}\n\n=====\n\n${prompt}` : prompt,
      env: { OPENCODE_CONFIG_CONTENT: configWith(base, role, readOnly ? READ_ONLY : NO_SUBAGENT) },
      sharedCached: false,
    };
  },

  // One line -> { first, usage: { tokens, usd } } at the end of a model step, { text, message } for a part of a reply,
  // { error } when the run failed, or {}. There is no result line: the driver adds these up.
  sessionEvent({ line }) {
    const o = parse(line);
    if (o?.type === 'step_finish') {
      const t = o.part?.tokens ?? {};
      const tokens = [t.input, t.output, t.reasoning, t.cache?.read, t.cache?.write].reduce((n, x) => n + (x ?? 0), 0);
      return { first: { cacheRead: t.cache?.read ?? null }, usage: { tokens, usd: o.part?.cost ?? 0 } };
    }
    if (o?.type === 'text') return { text: o.part?.text ?? '', message: o.part?.messageID ?? null };
    if (o?.type === 'error') return { error: o.error?.message ?? 'unknown error' };
    return {};
  },
};

export default forkAdapter({ host: 'opencode', root: '.opencode', pluginFile: '.opencode/plugins/go-getter.js', extra: headless });
