/**
 * ENG-3834: reading a stranger's HTML in time that grows with its length, not with its square.
 *
 * `<h1[^>]*>([\s\S]*?)<\/h1>` and `<[^>]+>` scan to the end of the page from every "<" when the closing part is missing. A 2 MB page of
 * "<" then holds the event loop for minutes. These helpers find the same matches with forward scans, and stop looking for a closing part
 * once it is known to be missing.
 */

import { decode } from 'html-entities';

/** ASCII-only lower case: keeps every index of the original string (a full toLowerCase can change the length of some characters). */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

export interface HtmlBlock {
  /** Where the block starts, and where the text after it starts. */
  start: number;
  end: number;
  inner: string;
}

/** Same matches as `/<(a|b)(?=[\s/>])[^>]*>([\s\S]*?)<\/\1>/gi`, with `tags` as the names: `a` does not match `<article>`. */
export function* htmlBlocks(html: string, ...tags: string[]): Generator<HtmlBlock> {
  const lower = asciiLower(html);
  const open = new RegExp(`<(${tags.join('|')})(?=[\\s/>])`, 'g');
  const neverClosed = new Set<string>();
  for (let m = open.exec(lower); m; m = open.exec(lower)) {
    if (neverClosed.has(m[1])) continue;
    const bracket = lower.indexOf('>', open.lastIndex);
    if (bracket < 0) return;
    const close = `</${m[1]}>`;
    const innerEnd = lower.indexOf(close, bracket + 1);
    if (innerEnd < 0) {
      neverClosed.add(m[1]);
      continue;
    }
    const end = innerEnd + close.length;
    yield { start: m.index, end, inner: html.slice(bracket + 1, innerEnd) };
    open.lastIndex = end;
  }
}

/**
 * `html` without what a visitor never sees: comments, scripts and styles, in the order a browser meets them. `<!--` inside a script, a title,
 * a text box or a quoted attribute is not a comment. One without an end stays, because removing it would hide the rest of the page (ENG-3854).
 */
export function withoutUnseen(html: string, { keepScripts = false } = {}): string {
  const lower = asciiLower(html);
  const open = /<(?:!--|(script|style|title|textarea)(?=[\s/>])|\/?[a-z])/g;
  const neverClosed = new Set<string>();
  const openQuotes = new Set<string>();
  let out = '';
  let from = 0;
  for (let m = open.exec(lower); m; m = open.exec(lower)) {
    const name = m[1];
    if (!name && m[0] !== '<!--') {
      open.lastIndex = tagEnd(lower, open.lastIndex, /[<>]|=\s*["']/g, openQuotes);
      continue;
    }
    const kind = name ?? '-->';
    if (neverClosed.has(kind)) continue;
    let end = -1;
    if (name) {
      // As in a browser, `</script >` ends a script too.
      const close = new RegExp(`</${name}(?=[\\s/>])`, 'g');
      const bracket = lower.indexOf('>', open.lastIndex);
      close.lastIndex = bracket;
      if (bracket >= 0 && close.test(lower)) end = lower.indexOf('>', close.lastIndex);
    } else {
      // `<!-->` is a whole comment, so its end may start two characters after its start.
      end = lower.indexOf('-->', m.index + 2);
      if (end >= 0) end += 2;
    }
    if (end < 0) {
      neverClosed.add(kind);
      continue;
    }
    open.lastIndex = end + 1;
    if (name === 'title' || name === 'textarea' || (name === 'script' && keepScripts)) continue;
    // A comment doesn't separate words: React writes "$9" as `$<!-- -->9`.
    out += html.slice(from, m.index) + (name ? ' ' : '');
    from = end + 1;
  }
  return out + html.slice(from);
}

/** Same result as `html.replace(/<[^>]+>/g, ' ')`. */
export function tagsToSpaces(html: string): string {
  let out = '';
  let from = 0;
  let start = html.indexOf('<');
  while (start >= 0) {
    const end = html.indexOf('>', start + 1);
    if (end < 0) break;
    if (end > start + 1) {
      out += `${html.slice(from, start)} `;
      from = end + 1;
    }
    start = html.indexOf('<', end + 1);
  }
  return out + html.slice(from);
}

/** The text of a page from `withoutUnseen`, or of a part of it: no tags, characters such as `&amp;` decoded, one space between words. */
export function visibleText(html: string): string {
  return decode(tagsToSpaces(html)).replace(/\s+/g, ' ').trim();
}

/** The content of the first `<meta name="...">` with that name, decoded, or null. */
export function metaContent(html: string, name: string): string | null {
  for (const tag of openTags(html, 'meta')) {
    const attributes = attributesOf(tag);
    const content = attributes.get('content');
    if (content !== undefined && isNamed(attributes, name)) return decode(content, { scope: 'attribute' });
  }
  return null;
}

export function hasMeta(html: string, name: string): boolean {
  for (const tag of openTags(html, 'meta')) if (isNamed(attributesOf(tag), name)) return true;
  return false;
}

/** The label of each `<input type="submit">` or `<input type="button">`, decoded. */
export function inputButtonLabels(html: string): string[] {
  const labels: string[] = [];
  for (const tag of openTags(html, 'input')) {
    const attributes = attributesOf(tag);
    if (!/^\s*(submit|button)\s*$/i.test(attributes.get('type') ?? '')) continue;
    const label = attributes.get('value');
    if (label) labels.push(decode(label, { scope: 'attribute' }).replace(/\s+/g, ' ').trim());
  }
  return labels;
}

/** `<meta name=viewport/>` is meant as "viewport", although a browser reads the "/" as part of the value. */
function isNamed(attributes: Map<string, string>, name: string): boolean {
  return attributes.get('name')?.trim().replace(/\/$/, '').toLowerCase() === name;
}

/** The attributes of a tag from `openTags`. As in a browser, the first of two with one name counts, and text inside a value is not an attribute. */
function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const m of tag.replace(/^<[a-z]+/i, '').matchAll(/([^\s"'/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']\S*)))?/g)) {
    const name = m[1].toLowerCase();
    if (!attributes.has(name)) attributes.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attributes;
}

/** Each opening tag with that name, up to the ">" that ends it, never overlapping. A ">" inside a quoted value doesn't end the tag. */
function* openTags(html: string, name: 'meta' | 'input'): Generator<string> {
  const open = new RegExp(`<${name}(?=[\\s/>])`, 'gi');
  const openQuotes = new Set<string>();
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const end = tagEnd(html, open.lastIndex, />|=\s*["']/g, openQuotes);
    yield html.slice(m.index, end);
    open.lastIndex = end;
  }
}

/** Where a tag ends: the first match of `step` that is not the start of a quoted value. `openQuotes` remembers quotes that never close. */
function tagEnd(html: string, from: number, step: RegExp, openQuotes: Set<string>): number {
  step.lastIndex = from;
  for (let s = step.exec(html); s; s = step.exec(html)) {
    if (s[0] === '>' || s[0] === '<') return s.index;
    const quote = s[0].slice(-1);
    const close = openQuotes.has(quote) ? -1 : html.indexOf(quote, step.lastIndex);
    if (close < 0) openQuotes.add(quote);
    else step.lastIndex = close + 1;
  }
  return html.length;
}
