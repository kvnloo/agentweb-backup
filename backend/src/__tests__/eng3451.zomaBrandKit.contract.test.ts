/**
 * ENG-3451: contract for zomaBrandKit.ts, the look of Zoma's emails and browser pages. Pure string builders; nothing is mocked.
 * eng3234.zomaSiteLook.test.ts covers the emails and pages built with it; this file covers the kit's own functions, mainly what each
 * one escapes and what it leaves to its caller.
 */
import {
  ZOMA_COLORS,
  ZOMA_MARK_SVG,
  ZOMA_PAGE_CSS,
  zomaEmail,
  zomaEmailButton,
  zomaEmailLogoUrl,
  zomaMessageParts,
  zomaPageDocument,
  zomaStatGrid,
} from '../services/zomaBrandKit';

const ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ENV };
});

const HOSTILE = `<script>alert("x")</script> & 'q'`;
const HOSTILE_ESCAPED = '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;';
const count = (text: string, part: string) => text.split(part).length - 1;

describe('zomaEmailLogoUrl', () => {
  it.each([
    ['https://app.example.com', 'https://app.example.com/zoma-email-logo.png'],
    ['https://app.example.com/', 'https://app.example.com/zoma-email-logo.png'],
    ['https://app.example.com///', 'https://app.example.com/zoma-email-logo.png'],
    ['https://app.example.com/portal/', 'https://app.example.com/portal/zoma-email-logo.png'],
  ])('%p gives %p', (portalUrl, expected) => {
    expect(zomaEmailLogoUrl(portalUrl)).toBe(expected);
  });

  it('uses CUSTOMER_FRONTEND_URL when no portal url is given', () => {
    process.env.CUSTOMER_FRONTEND_URL = 'https://staging.example.com/';
    expect(zomaEmailLogoUrl()).toBe('https://staging.example.com/zoma-email-logo.png');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('falls back to the production portal when CUSTOMER_FRONTEND_URL is %s', (_name, value) => {
    if (value === undefined) delete process.env.CUSTOMER_FRONTEND_URL;
    else process.env.CUSTOMER_FRONTEND_URL = value;
    expect(zomaEmailLogoUrl()).toBe('https://app.agentweb.pro/zoma-email-logo.png');
  });
});

describe('zomaMessageParts', () => {
  it('a message with no blank line is all body, with no next line', () => {
    expect(zomaMessageParts('Connected.')).toEqual({ body: '<p>Connected.</p>', next: '' });
  });

  it('an empty message is an empty paragraph, not a throw', () => {
    expect(zomaMessageParts('')).toEqual({ body: '<p></p>', next: '' });
  });

  it('text after a blank line is the next line', () => {
    expect(zomaMessageParts('Connected.\n\nGo back to your agent.')).toEqual({
      body: '<p>Connected.</p>',
      next: '<p class="next">Go back to your agent.</p>',
    });
  });

  it('every later paragraph is its own next line, in order', () => {
    expect(zomaMessageParts('A\n\nB\n\nC').next).toBe('<p class="next">B</p><p class="next">C</p>');
  });

  it('a single newline does not split the body', () => {
    expect(zomaMessageParts('line one\nline two')).toEqual({ body: '<p>line one\nline two</p>', next: '' });
  });

  it('escapes both parts', () => {
    const parts = zomaMessageParts(`${HOSTILE}\n\n${HOSTILE}`);
    expect(parts.body).toBe(`<p>${HOSTILE_ESCAPED}</p>`);
    expect(parts.next).toBe(`<p class="next">${HOSTILE_ESCAPED}</p>`);
  });

  it('does not escape twice', () => {
    expect(zomaMessageParts('a &amp; b').body).toBe('<p>a &amp;amp; b</p>');
  });
});

describe('zomaPageDocument', () => {
  it('escapes the title in both places it appears', () => {
    const html = zomaPageDocument(HOSTILE, '<p>ok</p>');
    expect(html).toContain(`<title>${HOSTILE_ESCAPED}</title>`);
    expect(html).toContain(`<h1>${HOSTILE_ESCAPED}</h1>`);
    expect(html).not.toContain('<script>');
  });

  it('passes the body through as the caller wrote it (the caller escapes it)', () => {
    const body = '<p class="next">a &amp; b</p>';
    expect(zomaPageDocument('Title', body)).toContain(`<h1>Title</h1>${body}</main>`);
  });

  it('is one self-contained document: no image, script, link, import or external url', () => {
    const html = zomaPageDocument('Title', '<p>ok</p>');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html.endsWith('</html>')).toBe(true);
    expect(html).not.toMatch(/<img|<script|<link|@import|url\((?!#)/i);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(count(html, '<style>')).toBe(1);
    expect(html).toContain(`<style>${ZOMA_PAGE_CSS}</style>`);
    expect(count(html, ZOMA_MARK_SVG)).toBe(1);
    expect(html).toContain(`<meta name="theme-color" content="${ZOMA_COLORS.night}">`);
  });

  it('the mark and the stylesheet reference nothing outside the page', () => {
    expect(ZOMA_MARK_SVG).not.toMatch(/href=|https?:|<script|<image/i);
    expect(ZOMA_MARK_SVG).toMatch(/url\(#zg\)/);
    expect(ZOMA_PAGE_CSS).not.toMatch(/@import|url\(|https?:|expression\(/i);
  });
});

describe('zomaEmail', () => {
  it('wraps the body once, with the given logo', () => {
    const html = zomaEmail('<p>BODY-MARKER</p>', { logoUrl: 'https://cdn.example.com/logo.png' });
    expect(count(html, '<p>BODY-MARKER</p>')).toBe(1);
    expect(html).toContain('<img src="https://cdn.example.com/logo.png"');
    expect(html).toContain('alt="ZOMA"');
    expect(count(html, '<img')).toBe(1);
  });

  it('uses the portal logo when none is given', () => {
    process.env.CUSTOMER_FRONTEND_URL = 'https://staging.example.com';
    expect(zomaEmail('<p>x</p>')).toContain('<img src="https://staging.example.com/zoma-email-logo.png"');
  });

  it('carries no script, stylesheet or form', () => {
    expect(zomaEmail('<p>x</p>', { logoUrl: 'https://cdn.example.com/logo.png' })).not.toMatch(/<script|<style|<link|<form|javascript:/i);
  });

  it('opens and closes the same number of tables, rows and cells', () => {
    const html = zomaEmail('<p>x</p>', { logoUrl: 'https://cdn.example.com/logo.png' });
    for (const tag of ['table', 'tr', 'td', 'div']) expect(count(html, `<${tag}`)).toBe(count(html, `</${tag}>`));
  });
});

describe('zomaEmailButton', () => {
  it('puts the href and the label in as given: the caller escapes them', () => {
    const html = zomaEmailButton('https://example.com/a?b=1&amp;c=2', 'Open &amp; go');
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2"');
    expect(html).toContain('>Open &amp; go</a>');
    expect(count(html, '<a ')).toBe(1);
  });

  it('carries the colour on the table cell, for Outlook', () => {
    expect(zomaEmailButton('https://example.com', 'Go')).toContain(`bgcolor="${ZOMA_COLORS.cta}"`);
  });
});

describe('zomaStatGrid', () => {
  const stat = (n: number) => ({ label: `L${n}`, value: `V${n}` });

  it('no stats is an empty table', () => {
    expect(zomaStatGrid([], 3)).toBe('<table width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0"></table>');
  });

  it('escapes the label and the value', () => {
    const html = zomaStatGrid([{ label: HOSTILE, value: HOSTILE }], 2);
    expect(count(html, HOSTILE_ESCAPED)).toBe(2);
    expect(html).not.toContain('<script>');
  });

  it('puts detailHtml in as given: the caller escapes it', () => {
    const html = zomaStatGrid([{ label: 'Spend', value: '$10', detailHtml: '<div class="d">up 5%</div>' }], 2);
    expect(html).toContain('$10</div><div class="d">up 5%</div></td>');
  });

  it('a stat without detailHtml adds nothing after the value', () => {
    expect(zomaStatGrid([stat(1)], 1)).toContain('V1</div></td>');
    expect(zomaStatGrid([stat(1)], 1)).not.toContain('undefined');
  });

  it.each([
    [1, '100%'],
    [2, '50%'],
    [3, '33%'],
    [4, '25%'],
  ])('%i to a row gives each tile a width of %s', (perRow, width) => {
    expect(zomaStatGrid([stat(1)], perRow)).toContain(`<td valign="top" width="${width}"`);
  });

  it('pads a short last row with blank cells so it lines up', () => {
    const html = zomaStatGrid([stat(1), stat(2), stat(3), stat(4), stat(5)], 3);
    // Two rows of tiles and the spacer row between them.
    expect(count(html, '<tr>')).toBe(3);
    expect(count(html, '<td valign="top"')).toBe(5);
    expect(count(html, '<td width="33%"></td>')).toBe(1);
    // One spacer row between the two rows of tiles, spanning 3 tiles and 2 gaps.
    expect(count(html, '<td colspan="5" height="6"')).toBe(1);
  });

  it('a full grid has no blank cells, and a single row has no spacer', () => {
    const one = zomaStatGrid([stat(1), stat(2)], 2);
    expect(one).not.toContain('<td width="50%"></td>');
    expect(one).not.toContain('colspan');
    expect(count(one, '<td width="6"></td>')).toBe(1);
  });

  it('keeps the stats in order', () => {
    const html = zomaStatGrid([stat(1), stat(2), stat(3)], 2);
    expect(html.indexOf('V1')).toBeLessThan(html.indexOf('V2'));
    expect(html.indexOf('V2')).toBeLessThan(html.indexOf('V3'));
  });

  it('draws four across tighter than three across', () => {
    expect(zomaStatGrid([stat(1)], 4)).toContain('padding:7px 5px');
    expect(zomaStatGrid([stat(1)], 4)).toContain('font-size:15px;font-weight:600');
    expect(zomaStatGrid([stat(1)], 3)).toContain('padding:7px 7px');
    expect(zomaStatGrid([stat(1)], 3)).toContain('font-size:17px;font-weight:600');
  });
});
