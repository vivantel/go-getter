// Helpers the session-grant hook uses to read a short user message (grant-intent.mjs): the agent's last words from the host transcript, and a
// tool-less model call. Reading a release request lived here until decision no-release-approval removed release approvals.
import { spawnSync } from 'node:child_process';
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { cleanGitEnv } from './git-env.mjs';

const MAX_CONTEXT_CHARS = 700;

// The agent's last words before the user's message, from the host transcript (JSON lines), or ''. Best effort: the tail of the file only.
export function lastAgentText(transcriptPath) {
  if (typeof transcriptPath !== 'string') return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, 200_000);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue; // a line cut by the tail read
      }
      const content = entry?.message?.content;
      if (entry?.type !== 'assistant' || !content) continue;
      const text = (Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : String(content)).trim();
      if (text) return text.slice(-MAX_CONTEXT_CHARS);
    }
  } catch {
    // no transcript: the message is read alone
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return '';
}

// The model call: a fresh, tool-less `claude -p` on a small model. The child's own hooks are told not to read its prompt as the user's.
export function runClaude(args, { cwd, input }) {
  const r = spawnSync('claude', args, { cwd, input, encoding: 'utf8', timeout: 25_000, env: { ...cleanGitEnv(process.env), GO_GETTER_CLASSIFIER: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  return { code: r.error ? 127 : (r.status ?? 1), out: r.stdout ?? '', err: r.stderr ?? '' };
}
