// What a rendered artifact says, hashed, so `update` can tell a hand edit from an older rendering. Only the date and the
// version that wrote it are bookkeeping: any other field or the body, changed, is an edit.
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.mjs';
import { hashContent } from './reconcile.mjs';

export function renderedHash(content) {
  const { data, body } = parseFrontmatter(content);
  const { date: _date, 'go-getter': g, ...fields } = data;
  const { 'generated-by': _by, rendered: _rendered, ...generated } = g ?? {};
  const sorted = Object.keys(fields).sort().map((k) => [k, fields[k]]);
  return hashContent(JSON.stringify([sorted, generated, body.trim()]));
}

// `content` with the hash of what it says recorded under `go-getter.rendered`.
export function stampRendered(content) {
  const { data, body } = parseFrontmatter(content);
  if (!data['go-getter']) return content;
  return stringifyFrontmatter({ ...data, 'go-getter': { ...data['go-getter'], rendered: renderedHash(content) } }, body);
}

export const recordedHash = (content) => parseFrontmatter(content).data['go-getter']?.rendered;
