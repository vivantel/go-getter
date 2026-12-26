// What a rendered artifact says, hashed, so `update` can tell a hand edit from an older rendering. Only the date and the
// version that wrote it are bookkeeping: any other field, a `#` comment or the body, changed, is an edit. Line endings are
// not: a CRLF checkout says the same.
import { parseFrontmatter, stringifyFrontmatter, stripComment } from './frontmatter.mjs';
import { hashContent } from './reconcile.mjs';

export const toLf = (content) => content.replace(/\r\n/g, '\n');

const FENCED = /^---\r?\n[\s\S]*?\r?\n---/;

// The parsed data drops comments, so they are read from the source. A file with none hashes as it did before them.
const comments = (content) => (FENCED.exec(content)?.[0] ?? '').split('\n').map((line) => line.slice(stripComment(line).length).trim()).filter(Boolean);

export function renderedHash(content) {
  const text = toLf(content);
  const { data, body } = parseFrontmatter(text);
  const { date: _date, 'go-getter': g, ...fields } = data;
  const { 'generated-by': _by, rendered: _rendered, ...generated } = g ?? {};
  const sorted = Object.keys(fields).sort().map((k) => [k, fields[k]]);
  const own = comments(text);
  return hashContent(JSON.stringify([sorted, generated, body.trim(), ...(own.length ? [own] : [])]));
}

// `content` with the hash of what it says recorded under `go-getter.rendered`.
export function stampRendered(content) {
  const { data, body } = parseFrontmatter(content);
  if (!data['go-getter']) return content;
  return stringifyFrontmatter({ ...data, 'go-getter': { ...data['go-getter'], rendered: renderedHash(content) } }, body);
}

// `content` with `generated-by` moved to `by` and every other byte as it was: re-serialising would drop comments.
export const withGeneratedBy = (content, by) => content.replace(FENCED, (head) => head.replace(/^(go-getter:[ \t]*\r?\n(?:(?:[ \t#].*)?\r?\n)*?[ \t]+generated-by:[ \t]*)[^\s#]+/m, (_, key) => `${key}${by}`));

export const recordedHash = (content) => parseFrontmatter(content).data['go-getter']?.rendered;
