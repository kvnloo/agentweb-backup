// ENG-3854: emma_review_site read text that no visitor sees, and took a button's label from inside another attribute.
import { analyseHtml } from '../mcp/server/reviewSiteTool';

const review = (body: string) => analyseHtml(`<html><body>${body}</body></html>`, 'https://x.test/', 'https://x.test/');
const NO_CTA = 'No clear call to action (e.g. "Get started", "Book a demo") found.';
const ctaLine = (r: ReturnType<typeof review>) => r.strengths.find((s) => s.startsWith('Calls to action found'));

describe('a comment, a script and a style', () => {
  const BUTTONS = ['<a>Buy now</a>', '<button>Buy now</button>', '<input type=submit value="Buy now">'];
  it.each(BUTTONS.flatMap((b) => [`<!-- ${b} -->`, `<!--${b}-->`, `<script>x = '${b}'</script>`, `<SCRIPT type="a">'${b}'</SCRIPT>`, `<style>/* ${b} */</style>`, `<!--[if IE]>${b}<![endif]-->`]))('%s is not a call to action', (html) => {
    expect(review(html).conversionBlockers).toContain(NO_CTA);
  });

  it.each(['<!-- <h1>Old</h1> -->', "<script>'<h1>Old</h1>'</script>"])('%s is not a headline', (html) => {
    expect(review(`${html}<h1>New</h1>`).h1).toEqual(['New']);
  });

  it('has no title, description or words', () => {
    const r = analyseHtml('<!-- <title>Old title of the page</title><meta name="description" content="Old"> trusted by $9 --><title>New title of the page</title>', 'https://x.test/', 'https://x.test/');
    expect(r).toMatchObject({ title: 'New title of the page', metaDescription: null });
    expect(r.strengths).toEqual(['Title states: "New title of the page".']);
  });

  it.each(['<!-- no end ', '<script>no end ', '<style>no end '])('%s hides nothing when its end is missing everywhere', (html) => {
    expect(review(`${html}<h1>Payroll</h1>`).h1).toEqual(['Payroll']);
  });

  it.each([
    '<script>x = "<!--"</script>',
    '<style><!-- </style>',
    '<!-- <script> -->',
    '<!-->',
    '<!--->',
    '<!--[if !IE]><!-->',
    '<img alt="<!-- hero image">',
    `<a title='>' data-x = '<!-- x'></a>`,
    '<textarea><!-- sample</textarea>',
    '<title>The <!-- tag</title>',
  ])('%s does not hide the rest of the page', (html) => {
    const r = review(`${html}<h1>Payroll</h1><a>Get started</a><!-- end --><p>x</p>`);
    expect(r.h1).toEqual(['Payroll']);
    expect(ctaLine(r)).toBe('Calls to action found: "get started".');
  });

  it('a comment does not split a word or a price', () => {
    const r = review('<h1>Pay<!-- -->roll</h1><p>$<!-- -->9</p>');
    expect(r.h1).toEqual(['Payroll']);
    expect(r.strengths).toContain('Pricing or plan information is visible.');
  });

  it.each(['</script >', '</SCRIPT\n>', '</script/>'])('a script ends at %j', (end) => {
    expect(review(`<script>'<h1>Old</h1> trusted by $9'${end}<h1>New</h1>`).h1).toEqual(['New']);
  });

  it('a missing quote does not bring a comment back or hide the page', () => {
    expect(review('<img alt="x><!-- <h1>Old</h1> --><h1>New</h1>').h1).toEqual(['New']);
  });

  it.each(['<!-- <form></form> -->', '<!-- <a href="mailto:a@x.test">Mail</a> -->', '<!-- HubSpot tracking -->', '<style>.hubspot{}</style>'])('%s is not a way to capture a lead', (html) => {
    expect(review(html).conversionBlockers.join()).toContain('No form');
  });

  it.each(['<script>render("<form>")</script>', '<script src="https://js.hubspot.com/x.js"></script>', '<script src="//js.hsforms.net/forms/embed/v2.js"></script>', '<script>hbspt.forms.create({})</script>'])('%s still counts as a way to capture a lead', (html) => {
    expect(review(html).conversionBlockers.join()).not.toContain('No form');
  });
});

describe('text inside another attribute', () => {
  it.each([
    '<input type="submit" title="a value=donate" value="Buy now">',
    `<input title="type='text' value='donate'" type="submit" value="Buy now">`,
    '<input type=submit value="Buy now" value="Donate">',
    '<input type=submit value="Buy now"/>',
  ])('%s has its own label', (html) => {
    expect(ctaLine(review(html))).toBe('Calls to action found: "buy now".');
  });

  it('a "/" at the end of a value without quotes stays', () => {
    expect(review('<meta name=description content=and/or/>').metaDescription).toBe('and/or/');
  });

  it('is not the type of an input', () => {
    expect(review('<input title="a type=submit" value="Buy now">').conversionBlockers).toContain(NO_CTA);
  });

  it('is not the name or the content of a meta tag', () => {
    expect(review(`<meta name="description" data-old="a content='Old'" content="New">`).metaDescription).toBe('New');
    expect(review('<meta property="x" data-x="name=description" content="Old">').metaDescription).toBeNull();
  });
});
