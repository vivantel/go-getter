// go-getter pool acquire [--branch <b> | --session <id>] [--json] | release <slot|number|branch> [--expect <branch|->] [--force] [--backup] | status [--json]
import { fileURLToPath } from 'node:url';
import { acquire, claimsNote, poolStatus, release } from '../pool/slots.mjs';
import { endRun } from '../runs/record.mjs';
import { reap, reapInBackground } from '../pool/reap.mjs';
import { endSession, name, resume, slotOf } from '../pool/session.mjs';
import { readLease } from '../pool/lease.mjs';
import { adopt, outside, remove } from '../pool/adopt.mjs';
import { callerSession } from '../pool/caller.mjs';
import { doctor } from '../pool/doctor.mjs';
import { stashes } from '../pool/stash.mjs';
import { changes } from '../pool/state.mjs';
import { warm, warmInBackground } from '../pool/warm.mjs';

const USAGE = 'usage: go-getter pool acquire (--branch <name> | --session <id> | both) [--json] | release [<slot|number|branch>] [--expect <branch|->] [--force] [--backup] | status [--mine [--session <id>]] [--json] | warm [--sync] | reap [--sync] [--dry-run] [--json] | session <id> | name <branch> [--slot <pool-NN>] | end-session <id> [--backup] [--marked] | adopt <path|slot> [--branch <name>] [--session <id>] | adopt <slot> --free | remove <path> [--force] [--backup] | doctor [--dry-run]';

// The background runs write to a log file: each line there says when.
const stamped = (line) => (process.env.GO_GETTER_POOL_LOG === '1' ? `${new Date().toISOString()} ${line}` : line);
const say = (line) => console.log(stamped(line));
const warn = (m) => console.error(stamped(`pool: ${m}`));

export default function poolCommand({ args }) {
  const [sub, ...rest] = args;
  const flag = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const json = rest.includes('--json');
  try {
    if (sub === 'acquire') {
      const got = acquire(process.cwd(), { branch: flag('--branch'), session: flag('--session') });
      if (got.session) resume(process.cwd(), got.session);
      console.log(json ? JSON.stringify(got, null, 2) : got.path);
      return 0;
    }
    if (sub === 'release') {
      // With no slot named, the one this directory is in.
      const target = rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--expect') ?? slotOf(process.cwd())?.slot;
      if (!target) throw Object.assign(new Error(USAGE), { usage: true });
      const done = release(process.cwd(), target, { force: rest.includes('--force'), backup: rest.includes('--backup'), expect: flag('--expect') });
      // Only this command ends the slot's run: a session end, `reap` and `ship` free slots whose run is still being worked.
      // An unwritable run store does not undo the release.
      let ended = null;
      try { ended = endRun(done.path, { reason: 'slot released' }); } catch { /* the branch rule of plan run still covers it */ }
      if (ended) console.error(`pool release: the run on ${ended.plan} in this slot is ended`);
      console.log(json ? JSON.stringify(done, null, 2) : `released ${done.slot}${done.lostLease ? ` (no lease; HEAD ${done.branch ?? 'detached'})` : ''}${done.backup ? `; work saved in ${done.backup}` : ''}${claimsNote(done.claims)}`);
      return 0;
    }
    if (sub === 'session') {
      if (!rest[0]) throw Object.assign(new Error(USAGE), { usage: true });
      const got = acquire(process.cwd(), { session: rest[0] });
      resume(process.cwd(), rest[0]);
      console.log(json ? JSON.stringify(got, null, 2) : `${got.path} (session ${got.session})`);
      return 0;
    }
    if (sub === 'name') {
      if (!rest[0] || rest[0].startsWith('--')) throw Object.assign(new Error(USAGE), { usage: true });
      const got = name(process.cwd(), rest[0], { slot: flag('--slot') });
      console.log(json ? JSON.stringify(got, null, 2) : `${got.path} (${got.branch})`);
      return 0;
    }
    if (sub === 'end-session') {
      if (!rest[0] || rest[0].startsWith('--')) throw Object.assign(new Error(USAGE), { usage: true });
      // --marked: the background half of a session end, for the slots its hook recorded and nothing has cleared since.
      const got = endSession(process.cwd(), rest[0], { backup: rest.includes('--backup'), retry: rest.includes('--marked') });
      (json ? console.log : say)(json ? JSON.stringify(got, null, 2) : `${got.action}${got.slot ? ` ${got.slot}` : ''}: ${got.reason ?? `work saved in ${got.backup}`}${claimsNote(got.slots.flatMap((s) => s.claims ?? []))}`);
      return got.slots.some((s) => s.action === 'failed') ? 1 : 0;
    }
    if (sub === 'adopt' || sub === 'remove') {
      const target = rest.find((a, i) => !a.startsWith('--') && !['--branch', '--session'].includes(rest[i - 1]));
      if (!target) throw Object.assign(new Error(USAGE), { usage: true });
      const done = sub === 'adopt' ? adopt(process.cwd(), target, { branch: flag('--branch'), session: flag('--session'), free: rest.includes('--free') }) : remove(process.cwd(), target, { force: rest.includes('--force'), backup: rest.includes('--backup') });
      console.log(json ? JSON.stringify(done, null, 2) : sub === 'adopt' ? `${done.action} ${done.slot ?? done.path}${done.branch ? ` (${done.branch})` : ''}` : `removed ${done.path}${done.backup ? `; work saved in ${done.backup}` : ''}`);
      return 0;
    }
    if (sub === 'doctor') {
      const found = doctor(process.cwd(), { dryRun: rest.includes('--dry-run') });
      if (json) console.log(JSON.stringify(found, null, 2));
      else {
        // Listings are not repairs: a run with only those still says there was nothing to do.
        if (found.every((f) => ['backup', 'orphan', 'merged-branch', 'process'].includes(f.action))) console.log('nothing to do');
        for (const f of found) console.log(`${rest.includes('--dry-run') ? 'would ' : ''}${f.action}\t${f.slot ?? f.path ?? f.branch ?? ''}\t${f.reason}${f.bytes != null ? ` (${f.bytes} bytes)` : ''}${f.to ? `; moved to ${f.to}` : ''}`);
      }
      return 0;
    }
    if (sub === 'reap') {
      const cli = fileURLToPath(new URL('../../bin/go-getter.mjs', import.meta.url));
      if (!rest.includes('--sync') && !rest.includes('--dry-run')) {
        reapInBackground(process.cwd(), cli);
        console.log('reap: started in the background (log: .go-getter/pool/reap.log)');
        return 0;
      }
      const results = reap(process.cwd(), { dryRun: rest.includes('--dry-run'), log: warn });
      if (json) console.log(JSON.stringify(results, null, 2));
      else {
        for (const r of results) say(`${r.action}\t${r.slot}\t${r.keep ? `${r.keep}: ` : ''}${r.reason}${r.backup ? `; saved ${r.saved.files} files, ${r.saved.commits} commits in ${r.backup}` : ''}${claimsNote(r.claims)}${r.processes ? `; processes still inside: ${r.processes.join(', ')}` : ''}`);
        if (!results.length) say(results.busy ? 'reap: another reap is running; nothing done' : 'no claimed slots');
      }
      return 0;
    }
    if (sub === 'warm') {
      if (rest.includes('--sync')) {
        const done = warm(process.cwd(), { log: warn });
        say(done.busy ? 'warm: another warm is running; nothing done' : `warm: created ${done.created.length}, refreshed ${done.refreshed.length}${done.synced ? ', main checkout moved to the base' : ''}`);
      } else {
        warmInBackground(process.cwd(), fileURLToPath(new URL('../../bin/go-getter.mjs', import.meta.url)));
        console.log('warm: started in the background (log: .go-getter/pool/warm.log)');
      }
      return 0;
    }
    if (sub === 'status') {
      const s = poolStatus(process.cwd());
      const mine = rest.includes('--mine') ? (callerSession(flag('--session')) ?? (slotOf(process.cwd()) && readLease(s.main, slotOf(process.cwd()).slot)?.session)) : undefined;
      if (rest.includes('--mine') && !mine) throw new Error('pool status --mine: give --session <id> (or run it in a slot that records one)');
      const shown = (mine ? s.slots.filter((x) => x.lease?.session === mine) : s.slots).map((x) => (x.state === 'claimed' ? { ...x, dirty: changes(x.dir, s.config) } : x));
      const slots = shown.map((x) => ({ slot: x.slot, state: x.state, ...(x.warming && { warming: true }), ...(x.releasing && { releasing: true }), ...(x.warmFailed && { warmFailed: true }), ...(x.reason && { reason: x.reason }), ...(x.files && { files: x.files }), ...(x.owner && { owner: x.owner }), ...(x.orphaned && { orphaned: x.orphaned }), ...(x.branch && { branch: x.branch }), ...(x.dirty && { dirty: x.dirty }), ...(x.flag && { flag: x.flag, head: x.head }) }));
      const out = outside(process.cwd(), { config: s.config });
      const stash = stashes(s.main, slots);
      if (json) console.log(JSON.stringify({ available: s.available, counts: s.counts, slots, outside: out, stashes: stash }, null, 2));
      else {
        console.log(`available ${s.available} of ${s.config.size} (free ${s.counts.free}, cold ${s.counts.cold}, claimed ${s.counts.claimed}, unmanaged ${s.counts.unmanaged})`);
        for (const x of slots) console.log(`${x.slot}\t${x.state}${x.branch ? `\t${x.branch}` : ''}${x.dirty ? `\tdirty (${x.dirty} changed)` : ''}${x.warming ? '\twarming' : ''}${x.releasing ? '\treleasing' : ''}${x.warmFailed ? '\twarm failed' : ''}${x.reason ? `\t${x.reason}` : ''}${x.files ? ` (${x.files.join(', ')})` : ''}${x.owner ? `\towner ${x.owner.state} ${Math.round(x.owner.ageSeconds / 60)}m${x.owner.note ? ` (${x.owner.note})` : ''}` : ''}${x.orphaned ? `\torphaned: ${x.orphaned}` : ''}${x.flag ? `\t${x.flag} (HEAD ${x.head})` : ''}`);
        for (const o of out) console.log(`outside\t${o.path}\t${o.branch ?? 'detached'}${o.missing ? '\tmissing' : `\t${o.dirty} changed${o.merged ? '\tmerged' : ''}`}`);
        for (const t of stash) console.log(`stash\t${t.ref}\t${t.message}${t.slot ? `\t${t.slot}` : ''}`);
      }
      return 0;
    }
  } catch (err) {
    if (err.usage) {
      console.error(USAGE);
      return 2;
    }
    warn((err.stderr?.toString().trim() || err.message).split('\n')[0]);
    return 1;
  }
  console.error(USAGE);
  return 2;
}
