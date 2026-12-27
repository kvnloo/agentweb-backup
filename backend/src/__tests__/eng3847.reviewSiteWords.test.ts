// ENG-3847: emma_review_site looked for its words inside other words, so "registry" was a call to action and "integrated" was social proof.
import { analyseHtml } from '../mcp/server/reviewSiteTool';

const review = (body: string, head = '') => analyseHtml(`<html><head>${head}</head><body>${body}</body></html>`, 'https://x.test/', 'https://x.test/');
const NO_CTA = 'No clear call to action (e.g. "Get started", "Book a demo") found.';
const NO_PROOF = 'No social proof (testimonials, customer logos, case studies) detected.';
const ctaLine = (r: ReturnType<typeof review>) => r.strengths.find((s) => s.startsWith('Calls to action found'));

describe('calls to action', () => {
  it.each(['Facebook', 'Industry', 'Root zone registry', 'For startups', 'Playbooks', 'Country', 'Salesforce Starter'])('%s is not one', (text) => {
    const r = review(`<a href="/x">${text}</a>`);
    expect(ctaLine(r)).toBeUndefined();
    expect(r.conversionBlockers).toContain(NO_CTA);
  });

  it.each(['Get started', 'Start free trial', 'Sign up', 'Try it now', 'Book a demo', 'See demos', 'Contact us', 'Buy', 'Request access', 'Talk to sales', 'Join us'])('%s is one', (text) => {
    const r = review(`<button>${text}</button>`);
    expect(ctaLine(r)).toBe(`Calls to action found: "${text.toLowerCase()}".`);
    expect(r.conversionBlockers).not.toContain(NO_CTA);
  });

  it('a whole card that is a link is not one', () => {
    expect(review(`<a href="/x">Start here: ${'how to make the most of your trip '.repeat(3)}</a>`).conversionBlockers).toContain(NO_CTA);
  });

  it('an article is not a link, and the first link in it is found', () => {
    const r = review('<article class="post"><p>Start of a story</p><a href="/s">Get started</a></article><aside>Try</aside><abbr>Buy</abbr>');
    expect(ctaLine(r)).toBe('Calls to action found: "get started".');
  });
});

describe('social proof', () => {
  it.each(['Integrated tools', 'Generated reports', 'Preview the page'])('%s is not any', (text) => {
    expect(review(`<p>${text}</p>`).conversionBlockers).toContain(NO_PROOF);
  });

  it.each(['Testimonials', 'Our customers', 'Trusted by banks', 'Case study', 'Case studies', 'Reviews', 'Rated 4.8', '120+ companies'])('%s is', (text) => {
    expect(review(`<p>${text}</p>`).strengths).toContain('Social proof is present.');
  });
});

describe('texts from the page', () => {
  it('have a limit', () => {
    const long = 'word '.repeat(20_000);
    const r = review(`<h1>${long}</h1><h1>two ${long}</h1><a>start ${long}</a>`, `<title>${long}</title><meta name="description" content="${long}">`);
    expect([r.title, r.metaDescription, ...r.h1].map((t) => t!.length)).toEqual([300, 300, 300, 300]);
    expect(JSON.stringify(r).length).toBeLessThan(4_000);
  });

  it('are decoded', () => {
    const r = review('<h1>Books &#38; more</h1><a>Try Ben&#x27;s</a>', '<title>Video &amp; Audio</title><meta name="description" content="Fast &lt;5 min&gt; &quot;setup&quot;">');
    expect(r).toMatchObject({ title: 'Video & Audio', metaDescription: 'Fast <5 min> "setup"', h1: ['Books & more'] });
    expect(review('', '<meta name="description" content="See /?a=1&reg=2">').metaDescription).toBe('See /?a=1&reg=2');
    expect(ctaLine(r)).toBe('Calls to action found: "try ben\'s".');
  });
});
