// ENG-3834: anyone can point emma_review_site at a page of their own, so no page may hold the server.
import { analyseHtml, REVIEW_SITE_MAX_BYTES } from '../mcp/server/reviewSiteTool';
import { htmlBlocks, tagsToSpaces, withoutUnseen } from '../utils/linearHtml';

const review = (html: string) => analyseHtml(html, 'https://x.test/', 'https://x.test/');

describe('a 2 MB page made to be slow', () => {
  const pieces = [
    '<', '<>', '<script', '<script>', '<style ', '<title>', '<title', '<h1>', '<h1 ', '<a>', '<a ', '<button>', '<a><button>', '<meta ', '<meta>',
    '<meta name="description" ', '<meta name="description">', '<meta name="description" content=', "<meta content='", '<meta name="viewport ', '<meta a="', "<meta a='>", '="',
    '1', ' ', '<form', '<a></a>', '<h1></h1>', 'name="description"', '<input', '<input ', '<input type="submit" ', '<input type=submit value="', "<input type='submit' value='x'>", ' type=submit value=', '<input type=submit value =' + ' '.repeat(5000), '= ', '<meta name =' + ' '.repeat(5000), '&', '&amp;', '&#',
    '<!--', '<!-- ', '<!-->', '<!-- --', '<!--<script>', '<script><!--', '<!-- --><script></script>', '<input a', '<input a="', "<input a='b=\"", 'a=b ', 'a = ',
    '<script></script ', '<script></script', '<textarea>', '<title><!--', '<img alt="<!--', '<img alt="<!--">', "<i a='\"", '</a', '<i =' + ' '.repeat(5000),
  ];
  it.each(pieces.map((p) => [p.trim() || p, p]))('of %j is reviewed quickly', (_, piece) => {
    const page = piece.repeat(Math.floor(REVIEW_SITE_MAX_BYTES / piece.length));
    const started = Date.now();
    review(page);
    review(`<meta ${page}`);
    review(`<input ${page}`);
    // The old patterns need minutes for most of these; the limit is wide so that a busy machine doesn't fail it.
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('the same matches as the patterns they replace', () => {
  const PIECES = ['<', '>', '<a', '<A href="x">', '</a>', '</A>', '<article>', '<button>', '</button>', '<script', '<script>', '</script>', '<h1>', '</h1>', '<>', 'x', ' ', 'İ', '\n'];
  // A fixed sequence, so a failure can be repeated.
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pages = Array.from({ length: 5000 }, () => Array.from({ length: next(14) }, () => PIECES[next(PIECES.length)]).join(''));

  it('for blocks', () => {
    for (const page of pages) {
      const old = Array.from(page.matchAll(/<(a|button)(?=[\s/>])[^>]*>([\s\S]*?)<\/\1>/gi), (m) => [m.index, m[2]]);
      expect(Array.from(htmlBlocks(page, 'a', 'button'), (b) => [b.start, b.inner])).toEqual(old);
      expect(withoutUnseen(page)).toBe(page.replace(/<script(?=[\s/>])[^>]*>[\s\S]*?<\/script>/gi, ' '));
    }
  });

  it('for tags', () => {
    for (const page of pages) expect(tagsToSpaces(page)).toBe(page.replace(/<[^>]+>/g, ' '));
  });
});

describe('an ordinary page', () => {
  it('is reviewed as before', () => {
    const r = review(
      `<html><head><title>Acme &nbsp;payroll for <b>small</b> teams</title><META content="Payroll > paperwork" name="description"><meta name='viewport' content="x">
      <style>h1{}</style><script>var a="<h1>no</h1>"</script></head><body><h1 class="a">Payroll in
      5 minutes</h1><a href="/s"><span>Get started</span></a><button>Book a demo</button><form></form><p>120+ companies, $9 per month</p></body></html>`
    );
    expect(r).toMatchObject({ title: 'Acme payroll for small teams', metaDescription: 'Payroll > paperwork', conversionBlockers: [] });
    expect(r.strengths).toContain('Calls to action found: "get started", "book a demo".');
  });

  it('keeps a description with an apostrophe whole', () => {
    expect(review('<meta name="description" content="It\'s payroll">').metaDescription).toBe("It's payroll");
    expect(review("<meta name='description' content=''>").metaDescription).toBeNull();
  });
});
