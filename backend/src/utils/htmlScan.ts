/**
 * Search pages someone else wrote without ever reading the same text again from each unclosed tag
 * (ENG-3774). `/<!--[\s\S]*?-->/g` and `/<img\b([^>]*)>/g` do that: on a page of unclosed ones, twice
 * the length takes four times as long, and Node does nothing else meanwhile. These return what the
 * pattern would, in time that grows with the length only.
 */

/** Every `open…close` span, closest close first. `open` and `close` need the `g` flag. */
export function* spans(text: string, open: RegExp, close: RegExp): Generator<{ start: number; end: number }> {
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const o = open.exec(text);
    if (!o) return;
    close.lastIndex = o.index + o[0].length;
    // No close from here on means none for any later open either.
    if (!close.exec(text)) return;
    at = close.lastIndex;
    yield { start: o.index, end: at };
  }
}

/** `text.replace(/open[\s\S]*?close/g, by)` */
export function replaceSpans(text: string, open: RegExp, close: RegExp, by: string): string {
  let out = '';
  let at = 0;
  for (const s of spans(text, open, close)) {
    out += text.slice(at, s.start) + by;
    at = s.end;
  }
  return out + text.slice(at);
}

/** `html.replace(/<(names)\b([^>]*)>([\s\S]*?)<\/\1>/gi, by)` */
export function replaceElements(html: string, names: string[], by: (whole: string, attrs: string, body: string) => string): string {
  const open = new RegExp(`<(${names.join('|')})\\b`, 'gi');
  const unclosed = new Set<string>();
  let out = '';
  let at = 0;
  let gt = -1;
  for (let o = open.exec(html); o; o = open.exec(html)) {
    const attrsAt = open.lastIndex;
    if (gt < attrsAt) gt = html.indexOf('>', attrsAt);
    if (gt === -1) break;
    const name = o[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(`</${name}>`, 'gi');
    close.lastIndex = gt + 1;
    const c = close.exec(html);
    if (!c) {
      unclosed.add(name);
      continue;
    }
    out += html.slice(at, o.index) + by(html.slice(o.index, close.lastIndex), html.slice(attrsAt, gt), html.slice(gt + 1, c.index));
    at = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(at);
}
