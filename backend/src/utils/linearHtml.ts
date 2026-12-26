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

/** `html` with each `tag` block replaced by a space. */
export function withoutBlocks(html: string, tag: string): string {
  let out = '';
  let from = 0;
  for (const block of htmlBlocks(html, tag)) {
    out += `${html.slice(from, block.start)} `;
    from = block.end;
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

/** The text a visitor reads: no tags, scripts or styles, characters such as `&amp;` decoded, one space between words. */
export function visibleText(html: string): string {
  return decode(tagsToSpaces(withoutBlocks(withoutBlocks(html, 'script'), 'style'))).replace(/\s+/g, ' ').trim();
}

/** The value of the first `<meta name="...">` with that name, decoded, or null. An attribute value may contain ">", or the other kind of quote. */
export function metaContent(html: string, name: string): string | null {
  for (const { start, text } of metaTags(html)) {
    if (!hasName(text, name)) continue;
    const content = /content=["']/i.exec(text);
    if (!content) continue;
    const from = start + content.index + content[0].length;
    const to = html.indexOf(html[from - 1], from);
    return to < 0 ? null : decode(html.slice(from, to), { scope: 'attribute' });
  }
  return null;
}

export function hasMeta(html: string, name: string): boolean {
  for (const { text } of metaTags(html)) if (hasName(text, name)) return true;
  return false;
}

function hasName(tag: string, name: string): boolean {
  return new RegExp(`name=["']${name}["']`, 'i').test(tag);
}

/** Each `<meta` up to the ">" that ends it, never overlapping. A ">" inside a quoted value doesn't end the tag. */
function* metaTags(html: string): Generator<{ start: number; text: string }> {
  const open = /<meta/gi;
  const step = />|=["']/g;
  const neverClosed = new Set<string>();
  for (let m = open.exec(html); m; m = open.exec(html)) {
    let end = html.length;
    step.lastIndex = open.lastIndex;
    for (let s = step.exec(html); s; s = step.exec(html)) {
      if (s[0] === '>') {
        end = s.index;
        break;
      }
      const quote = s[0][1];
      const close = neverClosed.has(quote) ? -1 : html.indexOf(quote, step.lastIndex);
      if (close < 0) neverClosed.add(quote);
      else step.lastIndex = close + 1;
    }
    yield { start: m.index, text: html.slice(m.index, end) };
    open.lastIndex = end;
  }
}
