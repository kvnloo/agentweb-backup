/**
 * The company mailing address in the unsubscribe footer (CAN-SPAM). The likeliest regression is a change to every existing caller of
 * injectUnsubscribeUrl, so the first block runs the function as it was before this change against the new one, without the new argument.
 */
import { appendMailingAddressHtml, appendMailingAddressText, defaultUnsubscribeFooterHtml, injectUnsubscribeUrl, mailingAddressHtml } from '../utils/emailVariables';

/** injectUnsubscribeUrl exactly as it was on main before the mailing address (b1a924e23). */
function legacyInject(html: string, unsubscribeUrl: string, fallbackFooterHtml?: string): string {
  if (!html) return html;
  if (/\{\{unsubscribe(?:Url|_url)\}\}/i.test(html)) return html.replace(/\{\{unsubscribe(?:Url|_url)\}\}/gi, unsubscribeUrl);
  const updatedHtml = html.replace(/(<a\b[^>]*>)((?:(?!<\/a>)[\s\S])*?unsubscribe(?:(?!<\/a>)[\s\S])*?)(<\/a>)/gi, (_m, openTag, text, closeTag) => {
    const newOpenTag = openTag.replace(/href="[^"]*"/i, `href="${unsubscribeUrl}"`);
    const finalOpenTag = /href=/i.test(openTag) ? newOpenTag : openTag.replace(/<a\b/i, `<a href="${unsubscribeUrl}"`);
    return `${finalOpenTag}${text}${closeTag}`;
  });
  if (updatedHtml !== html) return updatedHtml;
  const footer = fallbackFooterHtml
    ? fallbackFooterHtml.replace(/\{\{unsubscribeUrl\}\}/gi, unsubscribeUrl)
    : `<div style="text-align:center;margin-top:40px;padding-top:20px;border-top:1px solid #eee;font-size:12px;color:#999;"><a href="${unsubscribeUrl}" style="color:#999;">Unsubscribe</a> from future emails</div>`;
  return html.replace(/<\/body>/i, `${footer}</body>`) + (/<\/body>/i.test(html) ? '' : footer);
}

const URL = 'https://app.example/crm-unsubscribe?listId=l&leadId=x&email=a%40b.c&sig=abc';
const CORPUS = [
  '',
  '<p>Hi</p>',
  '<html><body><p>Hi</p></body></html>',
  '<html><BODY><p>Hi</p></BODY></html>',
  '<p>Bye <a href="{{unsubscribeUrl}}">unsubscribe</a></p>',
  '<p>{{unsubscribe_url}} and {{UNSUBSCRIBEURL}}</p>',
  '<p><a href="https://old">Unsubscribe here</a></p>',
  '<p><a class="x">unsubscribe</a></p>',
  '<p><a href="https://site">Visit</a></p><p>no link</p>',
  'plain text with no tags',
];
const FOOTERS = [undefined, '<div class="f"><a href="{{unsubscribeUrl}}">Opt out</a></div>'];

describe('injectUnsubscribeUrl without a mailing address: byte-identical to before', () => {
  for (const html of CORPUS) {
    for (const footer of FOOTERS) {
      it(`${JSON.stringify(html).slice(0, 50)} / ${footer ? 'custom footer' : 'default footer'}`, () => {
        expect(injectUnsubscribeUrl(html, URL, footer)).toBe(legacyInject(html, URL, footer));
        expect(injectUnsubscribeUrl(html, URL, footer, null)).toBe(legacyInject(html, URL, footer));
        expect(injectUnsubscribeUrl(html, URL, footer, '')).toBe(legacyInject(html, URL, footer));
      });
    }
  }
  it('defaultUnsubscribeFooterHtml without an address is unchanged', () => {
    expect(defaultUnsubscribeFooterHtml(URL)).toBe(legacyInject('x', URL).slice(1));
  });
});

describe('injectUnsubscribeUrl with a mailing address', () => {
  const ADDRESS = 'Acme & Sons <HQ>\n1 "Main" St\nAustin, TX 78701';
  const ESCAPED = 'Acme &amp; Sons &lt;HQ&gt;<br>1 &quot;Main&quot; St<br>Austin, TX 78701';

  it('the standard footer carries the address (escaped) as its first line, before </body>', () => {
    const out = injectUnsubscribeUrl('<html><body><p>Hi</p></body></html>', URL, undefined, ADDRESS);
    expect(out).toContain(ESCAPED);
    expect(out.indexOf(ESCAPED)).toBeLessThan(out.indexOf('>Unsubscribe</a>'));
    expect(out.endsWith('</div></body></html>')).toBe(true);
    expect(out).not.toContain('<HQ>');
  });
  it('a placeholder link: replaced, and the address line follows the body', () => {
    const out = injectUnsubscribeUrl('<html><body><a href="{{unsubscribeUrl}}">unsubscribe</a></body></html>', URL, undefined, ADDRESS);
    expect(out).toContain(`href="${URL}"`);
    expect(out).toContain(ESCAPED);
    expect(out.indexOf(URL)).toBeLessThan(out.indexOf(ESCAPED));
    expect(out.endsWith('</div></body></html>')).toBe(true);
  });
  it("the email's own unsubscribe anchor: re-pointed, and the address line added", () => {
    const out = injectUnsubscribeUrl('<p><a href="https://old">Unsubscribe</a></p>', URL, undefined, ADDRESS);
    expect(out).toContain(`href="${URL}"`);
    expect(out).toContain(ESCAPED);
  });
  it('a custom footer: kept as written, the address line after it', () => {
    const out = injectUnsubscribeUrl('<p>Hi</p>', URL, '<div class="f"><a href="{{unsubscribeUrl}}">Opt out</a></div>', ADDRESS);
    expect(out.startsWith(`<p>Hi</p><div class="f"><a href="${URL}">Opt out</a></div>`)).toBe(true);
    expect(out).toContain(ESCAPED);
  });
  it('a body that already shows the address still gets it (always appended, never left out)', () => {
    const out = injectUnsubscribeUrl('<p>Acme, 1 Main St</p>', URL, undefined, 'Acme, 1 Main St');
    expect(out.split('Acme, 1 Main St').length - 1).toBe(2);
  });
  it('"$&" and "$1" in the address or a custom footer are put in literally (a replacement string would expand them)', () => {
    const out = injectUnsubscribeUrl('<html><body>x</body></html>', URL, undefined, 'Suite $& $1 $$');
    expect(out).toContain('Suite $&amp; $1 $$');
    expect(out).not.toContain('</body></body>');
    expect(appendMailingAddressHtml('<body>x</body>', 'A $& B')).toContain('A $&amp; B');
  });
});

describe('the text part and the helpers', () => {
  it('appendMailingAddressText adds a last block; none leaves the text exactly as it was', () => {
    expect(appendMailingAddressText('Hi Pat\n\n  ', '1 Main St\nAustin')).toBe('Hi Pat\n\n--\n1 Main St\nAustin\n');
    expect(appendMailingAddressText('Hi Pat\n', null)).toBe('Hi Pat\n');
    expect(appendMailingAddressText('Hi Pat\n', undefined)).toBe('Hi Pat\n');
  });
  it('appendMailingAddressHtml: before </body>, or at the end without one', () => {
    expect(appendMailingAddressHtml('<p>x</p>', 'A')).toMatch(/^<p>x<\/p><div [^>]*>A<\/div>$/);
    expect(appendMailingAddressHtml('<body><p>x</p></BODY>', 'A')).toMatch(/<div [^>]*>A<\/div><\/body>$/);
    expect(appendMailingAddressHtml('<p>x</p>', null)).toBe('<p>x</p>');
  });
  it('mailingAddressHtml escapes every HTML-significant character and drops blank lines', () => {
    expect(mailingAddressHtml(`a<script>'x'</script>\n\n b `)).toBe('a&lt;script&gt;&#39;x&#39;&lt;/script&gt;<br>b');
  });
});
