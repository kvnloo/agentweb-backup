/** ENG-3762: the text of an X ad post is measured the way X measures it. The counts below are twitter-text 3's. */
import { validateXAdsWriteShape, xPostLength } from '../mcp/xAdsToolkitWrites';

const post = (text: string) => validateXAdsWriteShape({ entity_type: 'AD_POST', action: 'CREATE', text, media_keys: ['3_111'] }, 'USD', true);
const LONG_LINK = `https://example.com/launch?utm_source=x&utm_campaign=${'a'.repeat(70)}`;

describe('ENG-3762 X post length', () => {
  it.each([
    ['plain text', 'Ship faster', 11],
    ['a short link', 'https://a.co', 23],
    ['a long link', LONG_LINK, 23],
    ['a link at the end of a sentence', `See ${LONG_LINK}.`, 28],
    ['a link in brackets', '(https://example.com/a)', 25],
    ['a link that ends in its own brackets', 'https://example.com/a_(b)', 23],
    ['a link with Cyrillic letters', 'http://example.com/Русские_слова', 23],
    ['two links', 'https://example.com/a https://example.com/b', 47],
    ['an emoji', 'Hi 👾', 5],
    ['an emoji with a skin tone', '🙋🏽', 2],
    ['a family emoji', '👨‍👩‍👧‍👦', 2],
    ['a joined emoji without its style mark', '👁‍🗨', 2],
    ['a flag', '🇺🇸', 2],
    ['a keycap', '1️⃣', 2],
    ['a heart', '❤️', 2],
    ['Chinese text', '中文', 4],
    ['an accent typed as its own character', 'cafe\u0301', 4],
    ['curly quotes and a dash', '“Fast” — now', 12],
  ])('counts %s', (_label, text, length) => {
    expect(xPostLength(text)).toBe(length);
  });

  it('accepts 280 with a long link and sends the text unchanged', () => {
    const text = `${'x'.repeat(256)} ${LONG_LINK}`;
    expect(post(text).fields.text).toBe(text);
    expect(() => post(`x${text}`)).toThrow('text must be 1-280 characters.');
  });

  it.each([
    ['emoji', '👾'],
    ['Chinese characters', '中'],
  ])('refuses 141 %s before the preview, as X would after it', (_label, ch) => {
    expect(() => post(ch.repeat(140))).not.toThrow();
    expect(() => post(ch.repeat(141))).toThrow('text must be 1-280 characters.');
  });

  it('refuses a very long run of full stops in a link without holding up the server', () => {
    const started = Date.now();
    expect(xPostLength(`https://example.com/${'.'.repeat(200_000)}a`)).toBe(23);
    expect(() => post(`https://example.com/${'.'.repeat(200_000)}`)).toThrow('text must be 1-280 characters.');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('leaves the website card headline as it was', () => {
    const card = (headline: string) => validateXAdsWriteShape(
      { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'], website_url: 'https://example.com', headline }, 'USD', true,
    );
    expect(() => card('中'.repeat(70))).not.toThrow();
    expect(() => card('中'.repeat(71))).toThrow('1-70 characters');
  });
});
