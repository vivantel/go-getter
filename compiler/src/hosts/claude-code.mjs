// Claude Code host adapter (plan host-adapters H2, decisions 0118 and 0119). Every operation takes and returns plain data:
// no callbacks, no shared state. An operation the adapter cannot do answers `{ missing: <capability> }`, never a guess.
import { md } from './agent-format.mjs';
import { setEvent } from './hook-events.mjs';

const HOOK_FILE = '.claude/settings.json';
const READ_ONLY_TOOLS = 'Read, Grep, Glob';
// A headless session of `plan drive` gets only the tools of its work: a top-level session otherwise carries every tool and skill of
// the host in each request.
const HEADLESS_READ_TOOLS = 'Read,Glob,Grep';
const HEADLESS_WORK_TOOLS = 'Read,Write,Edit,Glob,Grep,Bash';
// What a session writes to the prompt cache lives 5 minutes or an hour here, and the hour costs 60% more to write.
// https://code.claude.com/docs/en/prompt-caching ("Cache lifetime"): FORCE_PROMPT_CACHING_5M=1 forces five minutes for the main
// conversation and for everything else, over any other control. Without it a `-p` run counts as a main conversation: one hour on a
// subscription within its included usage, five minutes with an API key, a cloud provider or usage credits.
const SHORT_CACHE_ENV = { FORCE_PROMPT_CACHING_5M: '1' };
// The system prompt names the working directory and the memory paths, so sessions in different worktrees share no cached prefix unless
// those sections are moved out of it (https://code.claude.com/docs/en/prompt-caching, "Cache scope").
const PORTABLE_PROMPT = '--exclude-dynamic-system-prompt-sections';
// A headless session ends after this many turns, unless the caller names a limit.
const MAX_TURNS = '200';
const without = (args, flag) => args.filter((a, i) => a !== flag && !a.startsWith(`${flag}=`) && args[i - 1] !== flag);
const withoutAllowedTools = (args) => args.filter((a, i) => !/^--allowed-?[tT]ools$/.test(a) && !/^--allowed-?[tT]ools$/.test(args[i - 1] ?? ''));
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

export default {
  describe: () => ({ host: 'claude-code', kind: 'adapter', hookFile: HOOK_FILE, instructionFile: 'CLAUDE.md', selfPlugin: true, owned: ['.claude/agents/', HOOK_FILE, 'CLAUDE.md'], shared: [HOOK_FILE] }),

  // { env } -> { session, projectDir }: what a command run by this host can know of its caller. Both reach shell commands and hooks.
  callerContext: ({ env }) => ({ session: env.CLAUDE_CODE_SESSION_ID || null, projectDir: env.CLAUDE_PROJECT_DIR || null }),

  // { roster, role, route, capabilities } -> { content }. `route` is the cost-routing default { model, effort } or null.
  agent({ roster, role, route, capabilities }) {
    if (!capabilities?.agents) return { missing: 'agents' };
    const head = { name: role.id, description: role.description, ...(route ? { model: route.model, ...(route.effort ? { effort: route.effort } : {}) } : {}), ...(role.access === 'read-only' ? { tools: READ_ONLY_TOOLS } : {}) };
    return { content: md(head, roster, role) };
  },

  // { current, plugin, events: { preTool, postTool, userPrompt, sessionStart, sessionEnd, stop, subagentStop } } -> { file, config }.
  // `current` is the parsed settings file; each event is go-getter's hook entry or null (remove it).
  hookSettings({ current, plugin, events }) {
    // The marketplace is pinned to the release tag of the CLI that wrote it; other plugins and marketplaces are kept.
    const withPlugin = !plugin ? current : {
      ...current,
      extraKnownMarketplaces: { ...current.extraKnownMarketplaces, [plugin.marketplace]: { source: { source: 'github', repo: plugin.repo, ref: `v${plugin.version}` } } },
      enabledPlugins: { ...current.enabledPlugins, [`go-getter@${plugin.marketplace}`]: true },
    };
    // The host gives session ends 1.5 s together unless a project hook asks for longer (up to 60 s).
    const sessionEnd = events.sessionEnd && { ...events.sessionEnd, hooks: events.sessionEnd.hooks.map((h) => ({ ...h, timeout: 60 })) };
    const list = [
      [['hooks', 'PreToolUse'], events.preTool],
      [['hooks', 'PostToolUse'], events.postTool],
      [['hooks', 'UserPromptSubmit'], events.userPrompt ?? null],
      [['hooks', 'SessionStart'], events.sessionStart],
      [['hooks', 'SessionEnd'], sessionEnd],
      [['hooks', 'Stop'], events.stop],
      // The handoff check (handoff.mjs): absent from `events`, go-getter's entry is removed.
      [['hooks', 'SubagentStop'], events.subagentStop ?? null],
    ];
    return { file: HOOK_FILE, config: list.reduce((acc, [keys, entry]) => setEvent(acc, keys, entry), withPlugin) };
  },

  // { instructionFileKept } -> { outputs }: CLAUDE.md points at AGENTS.md unless the project keeps its own regular file.
  projectFiles: ({ instructionFileKept }) => ({ outputs: instructionFileKept ? {} : { 'CLAUDE.md': { symlink: 'AGENTS.md' } } }),

  // { decision: { ask, deny, reason } } -> { answer: { code, stdout, stderr } }.
  respond({ decision }) {
    if (decision.ask) {
      return { answer: { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: decision.reason } }), stderr: '' } };
    }
    if (!decision.deny) return { answer: { code: 0, stdout: '', stderr: '' } };
    return { answer: { code: 2, stdout: '', stderr: decision.reason } };
  },

  // { role } -> { file }: where the definition of an agent role lives, from the project root.
  agentFile: ({ role }) => ({ file: `.claude/agents/${role}.md` }),

  // One headless session, as a command to start (runs/drive.mjs starts it; nothing runs here).
  // { role, roleDefined, prompt, shared, readOnly, addDir, shortCache, separateDirs, extraArgs } -> { command, args, env, stdin?, sharedCached }.
  // `shared` is the layer the sessions of a wave have in common: it goes into the system prompt, which this host caches to its end,
  // so a sibling with the same layer reads it from the cache. `env` is added to the caller's environment.
  // `route` is the router's answer (its `delegateModel` is the value `--model` takes); the caller's `--model` wins over it unless
  // `forceModel`. A read-only session loads no MCP server and is denied every MCP tool: `--tools` alone does not remove them
  // (https://code.claude.com/docs/en/cli-reference).
  headlessSession({ role, roleDefined = false, prompt, shared = '', readOnly = false, addDir = null, shortCache = false, separateDirs = false, extraArgs = [], route = {}, forceModel = false }) {
    if (forceModel) extraArgs = without(without(extraArgs, '--model'), '--fallback-model');
    const named = extraArgs.some((a) => a === '--model' || a.startsWith('--model='));
    const limited = extraArgs.some((a) => a === '--max-turns' || a.startsWith('--max-turns='));
    return {
      command: 'claude',
      args: ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...(roleDefined ? ['--agent', role] : []), '--disable-slash-commands',
        ...(shared ? ['--append-system-prompt', shared] : []),
        ...(separateDirs ? [PORTABLE_PROMPT] : []),
        ...(route.delegateModel && !named ? ['--model', route.delegateModel] : []),
        ...(limited ? [] : ['--max-turns', MAX_TURNS]),
        ...(readOnly ? ['--tools', HEADLESS_READ_TOOLS, '--permission-mode', 'default', '--allowedTools', HEADLESS_READ_TOOLS, '--strict-mcp-config', '--disallowedTools', 'mcp__*'] : ['--tools', HEADLESS_WORK_TOOLS, '--permission-mode', 'acceptEdits']),
        ...(addDir ? ['--add-dir', addDir] : []),
        // The caller's extra arguments, without a tool allowance for a read-only session: a reviewer keeps the read tools it was given.
        ...(readOnly ? withoutAllowedTools(extraArgs) : extraArgs)],
      env: shortCache ? SHORT_CACHE_ENV : {},
      sharedCached: true,
    };
  },

  // One line of a headless session's output -> { first: { cacheRead } } at its first reply (its prompt prefix is in the cache from
  // then on), { result: { text, tokens, usd } } at its end (every model it used, its subagents included), or {}.
  sessionEvent({ line }) {
    const o = parse(line);
    if (!o) return {};
    if (typeof o.result === 'string') {
      const models = Object.values(o.modelUsage ?? {});
      const tokens = models.reduce((n, m) => n + (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cacheReadInputTokens ?? 0) + (m.cacheCreationInputTokens ?? 0), 0);
      return { result: { text: o.result, tokens, usd: o.total_cost_usd ?? 0 } };
    }
    if (o.type === 'assistant') return { first: { cacheRead: o.message?.usage?.cache_read_input_tokens ?? null } };
    return {};
  },

  // { result: { mcp, output } } -> { answer }: the result is replaced in place (fact 0031).
  respondPostTool({ result }) {
    const key = result.mcp ? 'updatedMCPToolOutput' : 'updatedToolOutput';
    return { answer: { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', [key]: result.output } }), stderr: '' } };
  },
};
