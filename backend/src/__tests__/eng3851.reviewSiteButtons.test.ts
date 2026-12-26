// ENG-3851: emma_review_site didn't see submit buttons, and counted one headline that is in the page twice as two.
import { analyseHtml } from '../mcp/server/reviewSiteTool';

const review = (body: string) => analyseHtml(`<html><body>${body}</body></html>`, 'https://x.test/', 'https://x.test/');
const NO_CTA = 'No clear call to action (e.g. "Get started", "Book a demo") found.';
const ctaLine = (r: ReturnType<typeof review>) => r.strengths.find((s) => s.startsWith('Calls to action found'));

describe('a button that is an <input>', () => {
  it.each([
    ['<input type="submit" class="btn lead-submit" name="cf-submitted" value="Get A Free Quote" />', 'get a free quote'],
    ["<INPUT value='Sign up' type='button'>", 'sign up'],
    ['<input type=submit value=Subscribe>', 'subscribe'],
    ['<input type="submit" data-value="Search" value="Try  Ben&#x27;s &gt; now">', "try ben's > now"],
    ['<input type = "submit" value = "Subscribe">', 'subscribe'],
    ['<input data-x = "a > b" type="submit" value="Join">', 'join'],
    ['<input data-x="a > b" type="submit" value="Join">', 'join'],
  ])('%s counts', (html, label) => {
    const r = review(html);
    expect(ctaLine(r)).toBe(`Calls to action found: "${label}".`);
    expect(r.conversionBlockers).not.toContain(NO_CTA);
  });

  it.each([
    '<input type="submit" value="Search">',
    '<input type="submit">',
    '<input type="submit" value="">',
    '<input type="text" value="Sign up">',
    '<input value="Sign up">',
    '<input data-type="submit" value="Sign up">',
    '<input type="submit" data-value="Sign up">',
  ])('%s does not', (html) => {
    expect(review(html).conversionBlockers).toContain(NO_CTA);
  });

  it('comes after the links', () => {
    expect(ctaLine(review('<input type="submit" value="Subscribe"><a>Get started</a>'))).toBe('Calls to action found: "get started", "subscribe".');
  });
});

describe('words', () => {
  it.each(['Signup', 'Schedule a call', 'Schedule your visit', 'Get a quote', 'Get your free estimate', 'Get free quotes and get a quote', 'Donate now', 'Contact us'])('%s is a call to action', (text) => {
    expect(review(`<a>${text}</a>`).conversionBlockers).not.toContain(NO_CTA);
  });

  it.each(['Contact center', 'Contact centre software', 'Schedule', 'Quotes', 'Famous quotes', 'Signups per month'])('%s is not', (text) => {
    expect(review(`<a>${text}</a>`).conversionBlockers).toContain(NO_CTA);
  });
});

describe('headlines', () => {
  it('the same one twice counts once', () => {
    const r = review('<h1 class="desktop">We make junk <br>disappear</h1><h1 class="mobile">We make junk disappear</h1>');
    expect(r.h1).toEqual(['We make junk disappear']);
    expect(r.positioning.join()).not.toContain('H1');
    expect(r.strengths).toContain('Headline: "We make junk disappear".');
  });

  it('different ones are still reported', () => {
    expect(review('<h1>One</h1><h1>Two</h1><h1>One</h1>').positioning).toContain('2 H1 headlines compete for the main message; pick one.');
  });
});

describe('meta tags written without quotes, or with spaces around the "="', () => {
  const NO_VIEWPORT = 'No mobile viewport meta tag; the page may render poorly on phones.';
  it.each(['<meta name=viewport content="width=device-width">', '<meta name = "viewport" content="x">', '<meta content="x" name=viewport>', '<meta content="x" name=viewport/>'])('%s is a viewport', (html) => {
    expect(review(html).conversionBlockers).not.toContain(NO_VIEWPORT);
  });

  it.each(['<meta name=viewport-x content="x">', '<meta name="my viewport" content="x">'])('%s is not', (html) => {
    expect(review(html).conversionBlockers).toContain(NO_VIEWPORT);
  });

  it('the description is read', () => {
    expect(review('<meta name=description content="Payroll > paperwork">').metaDescription).toBe('Payroll > paperwork');
    expect(review('<meta content = "Payroll > paperwork" name = "description">').metaDescription).toBe('Payroll > paperwork');
  });
});
