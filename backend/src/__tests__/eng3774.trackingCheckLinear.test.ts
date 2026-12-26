/**
 * ENG-3774: checking a landing page for its pixel or tag must not hold up the server, whatever is on
 * the page, and must find what it found before.
 */
import { replaceElements, replaceSpans, spans } from '../utils/htmlScan';
import { detectMetaPixels, stripInertJavaScript } from '../services/metaTrackingPreflight';
import { detectTrackingSnippets } from '../services/googleAdsTrackingPreflight';

const SIZE = 1_000_000;
const fill = (s: string) => s.repeat(Math.ceil(SIZE / s.length));
const PIXEL = `<script>fbq('init', '123456789012345')</script>`;

const PAGES: Record<string, string> = {
  'comments that never close': fill('<!--'),
  'script tags that never close': fill('<script '),
  'scripts that never close': fill('<script>'),
  'pre blocks that never close': fill('<pre>'),
  'images that never close': fill('<img '),
  'escaped scripts that never close': fill('&lt;script '),
  'only <': fill('<'),
  'one very long word in a script tag': `<script ${fill('a')}></script>`,
  'regex openings in a script': `<script>${fill('/[')}</script>`,
  'one long line of code': `<script>${fill('a+b=c(d);')}</script>`,
};

describe('ENG-3774: tracking check on a page of a million characters', () => {
  // On the old code these take from 2 seconds to more than 10 minutes each.
  it.each(Object.keys(PAGES))('%s', (name) => {
    const page = PIXEL + '<i>GTM-ABCD123</i><b id="GTM-WXYZ789">' + PAGES[name];
    const started = Date.now();
    expect(detectMetaPixels(page)).toEqual(['PIXEL:123456789012345']);
    expect(detectTrackingSnippets(page)).toEqual(['GTM:GTM-WXYZ789']);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('ENG-3774: the search helpers return what the patterns they replace return', () => {
  /** Pages put together at random from pieces, the same ones on every run. */
  const pages = (pieces: string[], count: number): string[] => {
    let seed = 3774;
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % 65536 % n;
    return Array.from({ length: count }, () => Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]).join(''));
  };
  const HTML = pages(['<pre', '<PRE', '<code', '<pre>', '<code>', '</pre>', '</PRE>', '</code>', '</pre', '>', '<', '<!--', '-->', '->', ' a="1"', 'x', '\n'], 20000);

  it('replaceSpans', () => {
    for (const p of HTML) expect(replaceSpans(p, /<!--/g, /-->/g, ' ')).toBe(p.replace(/<!--[\s\S]*?-->/g, ' '));
  });

  it('spans', () => {
    for (const p of HTML) expect([...spans(p, /<[^>]/g, />/g)].map((s) => p.slice(s.start, s.end))).toEqual(p.match(/<[^>]+>/g) ?? []);
  });

  it('replaceElements', () => {
    const by = (whole: string, attrs: string, body: string) => `[${whole.length}|${attrs}|${body}]`;
    for (const p of HTML) {
      expect(replaceElements(p, ['pre', 'code'], by)).toBe(
        p.replace(/<(pre|code)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (whole, _name, attrs, body) => by(whole, attrs, body)),
      );
    }
  });
});

describe('ENG-3774: code after a / is still read the same way', () => {
  it.each([
    ['a regex after an unfinished one on the same line', `x = /[ ; y = /fbq('init','1')/;`, `x = /[ ; y =  ;`],
    ['a regex after return, behind a long line', `${'a+b;'.repeat(50)}return   /fbq(/`, `${'a+b;'.repeat(50)}return    `],
    ['division after a name that ends in return', `${'a+b;'.repeat(50)}myreturn / 2; fbq(1) / 3`, `${'a+b;'.repeat(50)}myreturn / 2; fbq(1) / 3`],
  ])('%s', (_name, code, expected) => {
    expect(stripInertJavaScript(code)).toBe(expected);
  });
});
