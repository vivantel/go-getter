// Who is calling, when nobody says: a host that gives its commands a session id and a project directory names them through its
// adapter, so neutral code knows no host's variables. Subagents of one session share its id, so they cannot be told apart.
import { hostIds, hostOp } from '../hosts/registry.mjs';

export function hostContext(env = process.env) {
  for (const host of hostIds()) {
    const found = hostOp(host, 'callerContext', { env: { ...env } });
    if (!found.missing && (found.session || found.projectDir)) return found;
  }
  return { session: null, projectDir: null };
}

// The session the caller named itself: --session, then GO_GETTER_SESSION. Only this is enough to take over unsaved work: a host's id
// is shared by every agent of the session.
export const namedSession = (given, env = process.env) => given || env.GO_GETTER_SESSION || null;

// The named session, else the host's own id.
export const callerSession = (given, env = process.env) => namedSession(given, env) ?? hostContext(env).session ?? null;
