import { SsrfBlockedError } from '../utils/ssrfGuard';
import { crawlWebsiteLinks, SiteLinkCrawlerDeps } from '../services/siteLinkCrawlerService';

type Reply = { status: number; headers?: Record<string, string>; data?: string } | Error;

function fakeDeps(routes: Record<string, Reply>) {
  const calls: string[] = [];
  const deps: SiteLinkCrawlerDeps = {
    resolvePinned: async (url) => {
      if (/127\.0\.0\.1|169\.254\.169\.254/.test(url)) throw new SsrfBlockedError();
      return { hostname: new URL(url).hostname, address: '93.184.216.34', family: 4 };
    },
    request: async (url, _pinned, method) => {
      calls.push(`${method} ${url}`);
      const reply = routes[`${method} ${url}`] ?? routes[`* ${url}`];
      if (!reply) throw new Error(`No fixture for ${method} ${url}`);
      if (reply instanceof Error) throw reply;
      return { status: reply.status, headers: reply.headers ?? {}, data: reply.data ?? '' };
    },
    sleep: async () => { calls.push('SLEEP'); },
  };
  return { deps, calls };
}

describe('siteLinkCrawlerService', () => {
  it('crawls the same-origin graph and checks outbound links with HEAD then GET fallback', async () => {
    const { deps, calls } = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        data: '<a href="/missing">Missing</a><a href="/about">About</a><a href="https://outside.test/good">Good</a>',
      },
      'GET https://site.test/about': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        data: '<a href="/">Home</a><a href="/missing">Missing again</a><a href="https://outside.test/dead">Dead</a>',
      },
      'GET https://site.test/missing': { status: 404 },
      'HEAD https://outside.test/good': { status: 204 },
      'HEAD https://outside.test/dead': { status: 500 },
      'GET https://outside.test/dead': { status: 410 },
    });

    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, deps);

    expect(result).toMatchObject({ success: true, pagesScanned: 3, linksChecked: 4, brokenLinkCount: 2, truncated: false });
    expect(result.brokenLinks).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: 'https://site.test/missing', kind: 'internal', status: 404 }),
      expect.objectContaining({ url: 'https://outside.test/dead', kind: 'outbound', status: 410 }),
    ]));
    expect(calls).toEqual(expect.arrayContaining([
      'HEAD https://outside.test/dead',
      'GET https://outside.test/dead',
    ]));
    expect(result.brokenLinks.find((link) => link.url.endsWith('/missing'))?.foundOn).toHaveLength(2);
  });

  it('fails closed on private seeds and private redirect hops, and never GET-crawls off-origin pages', async () => {
    const privateSeed = fakeDeps({});
    await expect(crawlWebsiteLinks('http://127.0.0.1/', {}, privateSeed.deps)).rejects.toThrow(/private|internal/i);

    const redirected = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } },
    });
    await expect(crawlWebsiteLinks('https://site.test/', {}, redirected.deps)).rejects.toThrow(/private|internal/i);

    const outbound = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="https://other.test/page">Other</a>' },
      'HEAD https://other.test/page': { status: 200 },
    });
    await crawlWebsiteLinks('https://site.test/', {}, outbound.deps);
    expect(outbound.calls).toContain('HEAD https://other.test/page');
    expect(outbound.calls).not.toContain('GET https://other.test/page');

    const offsiteRedirect = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 302, headers: { location: 'https://other.test/page' } },
    });
    const stopped = await crawlWebsiteLinks('https://site.test/', {}, offsiteRedirect.deps);
    expect(stopped.unverifiableLinkCount).toBe(1);
    expect(offsiteRedirect.calls).not.toContain('GET https://other.test/page');
  });

  it('honors robots longest-match rules and reports skipped pages', async () => {
    const { deps, calls } = fakeDeps({
      'GET https://site.test/robots.txt': {
        status: 200,
        data: 'User-agent: *\nDisallow: /private/*\nAllow: /private/public$\n',
      },
      'GET https://www.site.test/robots.txt': { status: 503 },
      'GET https://site.test/': {
        status: 200,
        headers: { 'content-type': 'text/html' },
        data: '<a href="/private/secret">No</a><a href="/private/public">Yes</a><a href="/private/public/child">No child</a><a href="https://www.site.test/a">A</a><a href="https://www.site.test/b">B</a>',
      },
      'GET https://site.test/private/public': { status: 200, headers: { 'content-type': 'application/json' }, data: '<a href="/must-not-crawl">No</a>' },
    });

    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, deps);
    expect(result.robotsSkipped).toEqual(expect.arrayContaining(['https://site.test/private/secret', 'https://site.test/private/public/child', 'https://www.site.test/a', 'https://www.site.test/b']));
    expect(calls).not.toContain('GET https://site.test/private/secret');
    expect(calls).not.toContain('GET https://www.site.test/b');
    expect(result.robotsError).toBe('robots.txt for https://www.site.test returned HTTP 503');
    expect(calls).not.toContain('GET https://site.test/must-not-crawl');
    expect(calls).toContain('GET https://site.test/private/public');
  });

  describe('a page with <base href> (ENG-3849)', () => {
    const PAGE = 'https://site.test/blog/post';
    const scan = async (base: string, routes: Record<string, Reply>) => {
      const { deps, calls } = fakeDeps({
        'GET https://site.test/robots.txt': { status: 404 },
        [`GET ${PAGE}`]: { status: 200, headers: { 'content-type': 'text/html' }, data: `<head>${base}</head><a href="about">About</a>` },
        ...routes,
      });
      return { result: await crawlWebsiteLinks(PAGE, { requestDelayMs: 0 }, deps), calls };
    };
    const okAt = (url: string): Record<string, Reply> => ({ [`GET ${url}`]: { status: 200 }, 'GET https://site.test/blog/about': { status: 404 } });

    it.each([
      ['an absolute base', '<base href="https://site.test/">', 'https://site.test/about'],
      ['a relative base', '<base href="/docs/">', 'https://site.test/docs/about'],
      ['the first base with an address', '<base target="_blank"><base href="/"><base href="/no/">', 'https://site.test/about'],
    ])('resolves links against %s', async (_name, base, expected) => {
      const { result, calls } = await scan(base, okAt(expected));
      expect(calls).toContain(`GET ${expected}`);
      expect(calls).not.toContain('GET https://site.test/blog/about');
      expect(result).toMatchObject({ linksChecked: 1, brokenLinkCount: 0, unverifiableLinkCount: 0 });
    });

    it.each(['', '<base href="">', '<base href="http://">', '<base href="javascript:void(0)">', '<base href="data:text/html,x">'])('uses the page itself for %j', async (base) => {
      const { result } = await scan(base, okAt('https://site.test/unused'));
      expect(result.brokenLinks).toEqual([expect.objectContaining({ url: 'https://site.test/blog/about', status: 404 })]);
    });

    it('ignores a very long base, which would be parsed again for every link', async () => {
      const { result } = await scan(`<base href="https://site.test/${'a'.repeat(3_000)}/">`, okAt('https://site.test/unused'));
      expect(result.brokenLinks).toEqual([expect.objectContaining({ url: 'https://site.test/blog/about', status: 404 })]);
    });

    it('does not reach a private address through a base', async () => {
      const { result, calls } = await scan('<base href="http://169.254.169.254/">', {});
      expect(calls.join()).not.toContain('169.254.169.254');
      expect(result).toMatchObject({ brokenLinkCount: 0, unverifiableLinks: [expect.objectContaining({ url: 'http://169.254.169.254/about' })] });
    });
  });

  it('keeps the reason of a failed scan readable when the host name is too long for DNS (ENG-3849)', async () => {
    const dead = fakeDeps({});
    dead.deps.resolvePinned = async () => { throw new SsrfBlockedError('DNS lookup failed: ENOTFOUND'); };
    const reason = async (host: string) => (await crawlWebsiteLinks(`https://${host}/`, {}, dead.deps)).robotsError ?? '';
    const long = await reason(`${'a'.repeat(900)}.com`);
    expect(long).toContain('could not be resolved (DNS lookup failed)');
    expect(long.length).toBeLessThan(800);
    const allowed = `${`${'b'.repeat(60)}.`.repeat(4)}test`; // 248 characters, still a valid host: shown in full
    expect(await reason(allowed)).toContain(`the host ${allowed} could not be resolved`);
  });

  it('deduplicates cycles and reports a loud max-pages truncation', async () => {
    const { deps, calls } = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="/a">A</a>' },
      'GET https://site.test/a': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="/">Home</a><a href="/b">B</a>' },
    });

    const result = await crawlWebsiteLinks('https://site.test/', { maxPages: 2, requestDelayMs: 0 }, deps);
    expect(result).toMatchObject({ pagesScanned: 2, truncated: true });
    expect(calls.filter((call) => call === 'GET https://site.test/')).toHaveLength(1);
    expect(calls).not.toContain('GET https://site.test/b');
  });

  it('adopts only apex/www redirects and checks destination robots before its page', async () => {
    const { deps, calls } = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 301, headers: { location: 'https://www.site.test/home' } },
      'GET https://www.site.test/robots.txt': { status: 404 },
      'GET https://www.site.test/home': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="https://site.test/a">A</a>' },
      'GET https://site.test/a': { status: 200, headers: { 'content-type': 'text/html' }, data: '' },
    });
    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 1 }, deps);
    expect(result).toMatchObject({ crawlOrigin: 'https://www.site.test', pagesScanned: 2 });
    expect(calls.indexOf('GET https://www.site.test/robots.txt')).toBeLessThan(calls.indexOf('GET https://www.site.test/home'));
    expect(calls.filter((call) => call === 'SLEEP')).toHaveLength(calls.filter((call) => call.startsWith('GET ') || call.startsWith('HEAD ')).length);
  });

  it('rejects unsafe URLs and separates terminal DNS from transient failures', async () => {
    await expect(crawlWebsiteLinks('https://user:pass@site.test/')).rejects.toThrow(/credentials/);
    await expect(crawlWebsiteLinks('https://site.test:8443/')).rejects.toThrow(/port/);
    const deadSeed = fakeDeps({});
    deadSeed.deps.resolvePinned = async () => { throw new SsrfBlockedError('DNS lookup failed: ENOTFOUND'); };
    expect(await crawlWebsiteLinks('https://gone.test/', {}, deadSeed.deps)).toMatchObject({ success: false, brokenLinkCount: 1, pagesScanned: 0, robotsError: expect.stringMatching(/gone\.test could not be resolved/) });
    const flakySeed = fakeDeps({});
    flakySeed.deps.resolvePinned = async () => { throw new SsrfBlockedError('DNS lookup failed: getaddrinfo EAI_AGAIN robots-x.invalid'); };
    expect(await crawlWebsiteLinks('https://robots-x.invalid/', {}, flakySeed.deps)).toMatchObject({ success: false, pagesScanned: 0, robotsError: expect.stringMatching(/robots\.txt .*could not be resolved/) });
    const { deps, calls } = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="https://gone.test/">Gone</a><a href="https://busy.test/">Busy</a>' },
      'HEAD https://gone.test/': new Error('DNS lookup failed: ENOTFOUND'),
      'HEAD https://busy.test/': new Error('socket hang up'),
      'GET https://busy.test/': { status: 503 },
    });
    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, deps);
    expect(result.brokenLinks).toEqual([expect.objectContaining({ url: 'https://gone.test/', kind: 'outbound' })]);
    expect(result.unverifiableLinks).toEqual([expect.objectContaining({ url: 'https://busy.test/', status: 503 })]);
    expect(calls).toContain('GET https://busy.test/');
    expect(calls).not.toContain('GET https://gone.test/');
  });

  it('stops loudly at the whole-scan deadline', async () => {
    let clock = 0;
    const fixture = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="/next">Next</a>' },
    });
    const request = fixture.deps.request!;
    fixture.deps.now = () => clock;
    fixture.deps.request = async (...args) => { const reply = await request(...args); clock += 6; return reply; };
    const result = await crawlWebsiteLinks('https://site.test/', { deadlineMs: 10, requestDelayMs: 0 }, fixture.deps);
    expect(result).toMatchObject({ success: false, truncated: true, deadlineExceeded: true, pagesScanned: 1 });
    const hung = fakeDeps({});
    hung.deps.resolvePinned = async () => new Promise<never>(() => undefined);
    expect(await crawlWebsiteLinks('https://site.test/', { deadlineMs: 1 }, hung.deps)).toMatchObject({ deadlineExceeded: true, truncated: true });
    const hungRequest = fakeDeps({});
    hungRequest.deps.request = async () => new Promise<never>(() => undefined);
    expect(await crawlWebsiteLinks('https://site.test/', { deadlineMs: 1, requestDelayMs: 0 }, hungRequest.deps)).toMatchObject({ deadlineExceeded: true, truncated: true });
  });

  it('caps URL, response body, and unique-link output', async () => {
    await expect(crawlWebsiteLinks(`https://site.test/${'x'.repeat(2_100)}`)).rejects.toThrow(/maximum length/);
    const oversized = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: 'x'.repeat(1_000_001) },
    });
    expect(await crawlWebsiteLinks('https://site.test/', {}, oversized.deps)).toMatchObject({ truncated: true, unverifiableLinkCount: 1 });
    const capped = fakeDeps({
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, headers: { 'content-type': 'text/html' }, data: '<a href="/a">A</a><a href="/b">B</a>' },
      'GET https://site.test/a': { status: 200, headers: { 'content-type': 'text/html' }, data: '' },
    });
    expect(await crawlWebsiteLinks('https://site.test/', { maxLinks: 1, requestDelayMs: 0 }, capped.deps)).toMatchObject({ truncated: true, pagesScanned: 2 });
  });
});

// ENG-139: the scan fetched one page at a time, so a site of a few hundred pages never finished inside the deadline and every
// scheduled scan came back incomplete (and was emailed). These pin the behaviour that makes a full crawl fit: bounded concurrency,
// the same answer as the one-at-a-time crawl, politeness limits, and a deterministic report.
describe('siteLinkCrawlerService bounded concurrency (ENG-139)', () => {
  const html = { 'content-type': 'text/html' };
  const ticks = async (count: number) => { for (let i = 0; i < count; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

  type Route = { status: number; data?: string; ticks?: number };

  function liveSite(routes: Record<string, Route>) {
    const log = {
      pageStarts: [] as Array<{ url: string; others: number }>,
      activePages: 0, maxPages: 0, active: 0, maxActive: 0,
      activeByHost: new Map<string, number>(), maxByHost: new Map<string, number>(),
    };
    const deps: SiteLinkCrawlerDeps = {
      resolvePinned: async (url) => ({ hostname: new URL(url).hostname, address: '93.184.216.34', family: 4 }),
      sleep: async () => undefined,
      request: async (url, _pinned, method) => {
        const host = new URL(url).hostname;
        const isPage = method === 'GET' && host === 'site.test' && !url.endsWith('/robots.txt');
        if (isPage) {
          log.pageStarts.push({ url, others: log.activePages });
          log.activePages++;
          log.maxPages = Math.max(log.maxPages, log.activePages);
        }
        log.active++;
        log.maxActive = Math.max(log.maxActive, log.active);
        const hostActive = (log.activeByHost.get(host) ?? 0) + 1;
        log.activeByHost.set(host, hostActive);
        log.maxByHost.set(host, Math.max(log.maxByHost.get(host) ?? 0, hostActive));
        try {
          const route = routes[`${method} ${url}`] ?? routes[`* ${url}`] ?? (url.endsWith('/robots.txt') ? { status: 404 } : undefined);
          if (!route) throw new Error(`No fixture for ${method} ${url}`);
          await ticks(route.ticks ?? 1);
          return { status: route.status, headers: html, data: route.data ?? '' };
        } finally {
          log.active--;
          log.activeByHost.set(host, (log.activeByHost.get(host) ?? 1) - 1);
          if (isPage) log.activePages--;
        }
      },
    };
    return { deps, log };
  }

  /** home -> every page; each page links home and out to a few hosts. */
  function bigSite(pages: number, overrides: Record<string, Route> = {}) {
    const routes: Record<string, Route> = {};
    routes['GET https://site.test/'] = {
      status: 200,
      data: Array.from({ length: pages }, (_v, i) => `<a href="/p${i}">p${i}</a>`).join(''),
    };
    for (let i = 0; i < pages; i++) {
      routes[`GET https://site.test/p${i}`] = {
        status: 200,
        ticks: 2,
        data: `<a href="/">home</a><a href="https://o${i % 4}.test/l${i}">out</a><a href="https://o${(i + 1) % 4}.test/m${i}">out2</a>`,
      };
      routes[`HEAD https://o${i % 4}.test/l${i}`] = { status: 200 };
      routes[`HEAD https://o${(i + 1) % 4}.test/m${i}`] = { status: 200 };
    }
    return { ...routes, ...overrides };
  }

  const dead = {
    'GET https://site.test/p7': { status: 404 },
    'HEAD https://o1.test/l5': { status: 404 },
    'GET https://o1.test/l5': { status: 404 },
    'HEAD https://o3.test/m10': { status: 410 },
    'GET https://o3.test/m10': { status: 410 },
  } as Record<string, Route>;

  it('fetches a few pages at once and reaches the same answer as the one-at-a-time crawl', async () => {
    const sequential = liveSite(bigSite(40, dead));
    const parallel = liveSite(bigSite(40, dead));
    const base = { requestDelayMs: 0, maxPages: 100, maxLinks: 500 };
    const one = await crawlWebsiteLinks('https://site.test/', base, sequential.deps);
    const many = await crawlWebsiteLinks('https://site.test/', { ...base, concurrency: 3 }, parallel.deps);

    expect(sequential.log.maxPages).toBe(1);
    expect(parallel.log.maxPages).toBeGreaterThan(1);
    expect(parallel.log.maxPages).toBeLessThanOrEqual(3);
    expect(many).toEqual(one);
    expect(many).toMatchObject({ success: true, pagesScanned: 41, truncated: false, brokenLinkCount: 3 });
    expect(many.brokenLinks.map((link) => link.url)).toEqual(['https://o1.test/l5', 'https://o3.test/m10', 'https://site.test/p7']);
  });

  it('never starts more pages than max_pages even with several in flight', async () => {
    const site = liveSite(bigSite(20));
    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, maxPages: 5, concurrency: 3 }, site.deps);
    expect(result).toMatchObject({ pagesScanned: 5, truncated: true });
    expect(site.log.pageStarts.length).toBeLessThanOrEqual(5);
  });

  it('checks outbound links in parallel across hosts but never more than two at once on one host', async () => {
    const routes: Record<string, Route> = {
      'GET https://site.test/': {
        status: 200,
        data: [
          ...Array.from({ length: 12 }, (_v, i) => `<a href="https://slow.test/a${i}">a</a>`),
          ...Array.from({ length: 6 }, (_v, i) => `<a href="https://other${i}.test/z">z</a>`),
        ].join(''),
      },
    };
    for (let i = 0; i < 12; i++) routes[`HEAD https://slow.test/a${i}`] = { status: 200, ticks: 3 };
    for (let i = 0; i < 6; i++) routes[`HEAD https://other${i}.test/z`] = { status: 200, ticks: 3 };
    const parallel = liveSite(routes);
    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency: 3 }, parallel.deps);
    expect(result).toMatchObject({ success: true, linksChecked: 18, brokenLinkCount: 0, truncated: false });
    expect(parallel.log.maxByHost.get('slow.test')).toBe(2);
    expect(parallel.log.maxActive).toBeGreaterThan(2);
    expect(parallel.log.maxActive).toBeLessThanOrEqual(8);

    const sequential = liveSite(routes);
    await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, sequential.deps);
    expect(sequential.log.maxActive).toBe(1);
  });

  it.each([429, 503])('drops to one page at a time as soon as the site answers %i', async (status) => {
    const pages = 12;
    const routes = bigSite(pages, { 'GET https://site.test/p0': { status, ticks: 1 }, 'GET https://site.test/p1': { status: 200, ticks: 8 }, 'GET https://site.test/p2': { status: 200, ticks: 8 } });
    const site = liveSite(routes);
    const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency: 3 }, site.deps);
    expect(result.pagesScanned).toBe(pages + 1);
    const later = site.log.pageStarts.filter((start) => !/\/p[012]$/.test(start.url) && start.url !== 'https://site.test/');
    expect(later).toHaveLength(pages - 3);
    for (const start of later) expect(start.others).toBe(0);
  });

  it('lists broken links in the same order whatever order the pages answer in', async () => {
    const routes: Record<string, Route> = {
      'GET https://site.test/': { status: 200, data: '<a href="/c">c</a><a href="/b">b</a><a href="/a">a</a>' },
      'GET https://site.test/a': { status: 404, ticks: 9 },
      'GET https://site.test/b': { status: 404, ticks: 5 },
      'GET https://site.test/c': { status: 404, ticks: 1 },
    };
    for (const concurrency of [undefined, 3]) {
      const result = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency }, liveSite(routes).deps);
      expect(result.brokenLinks.map((link) => link.url)).toEqual(['https://site.test/a', 'https://site.test/b', 'https://site.test/c']);
    }
  });

  it('stops loudly at the deadline when several requests are still in flight', async () => {
    const site = liveSite({
      'GET https://site.test/': { status: 200, data: '<a href="/x">x</a><a href="/y">y</a><a href="/z">z</a><a href="/w">w</a>' },
    });
    const request = site.deps.request!;
    // The home page answers; every later page hangs forever, so three are in flight when the deadline passes.
    site.deps.request = async (url, pinned, method, timeoutMs, maxBytes) => (
      url === 'https://site.test/' || url.endsWith('/robots.txt') ? request(url, pinned, method, timeoutMs, maxBytes) : new Promise<never>(() => undefined)
    );
    const result = await crawlWebsiteLinks('https://site.test/', { deadlineMs: 40, requestDelayMs: 0, concurrency: 3 }, site.deps);
    expect(result).toMatchObject({ success: false, truncated: true, deadlineExceeded: true, pagesScanned: 1 });
  });

  it('refuses a private seed with concurrency on', async () => {
    const privateSeed = liveSite({});
    privateSeed.deps.resolvePinned = async () => { throw new SsrfBlockedError(); };
    await expect(crawlWebsiteLinks('http://127.0.0.1/', { concurrency: 3 }, privateSeed.deps)).rejects.toThrow(/private|internal/i);
  });

  it('looks each host up once per scan, and does not remember a failed lookup', async () => {
    const site = liveSite(bigSite(15));
    const looked: string[] = [];
    const resolve = site.deps.resolvePinned!;
    site.deps.resolvePinned = async (url) => { looked.push(new URL(url).hostname); return resolve(url); };
    await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency: 3 }, site.deps);
    expect(looked.filter((host) => host === 'site.test')).toHaveLength(1);
    expect(new Set(looked).size).toBe(looked.length);

    let attempts = 0;
    const flaky = liveSite({
      'GET https://site.test/': { status: 200, data: '<a href="https://gone.test/a">a</a><a href="https://gone.test/b">b</a>' },
    });
    const base = flaky.deps.resolvePinned!;
    flaky.deps.resolvePinned = async (url) => {
      if (new URL(url).hostname === 'gone.test') { attempts++; throw new SsrfBlockedError('DNS lookup failed: getaddrinfo EAI_AGAIN gone.test'); }
      return base(url);
    };
    await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, flaky.deps);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it('lists each unsafe link once and counts it toward max_links', async () => {
    const unsafe = Array.from({ length: 6 }, (_v, i) => `<a href="https://user${i}:pw@evil.test/">u${i}</a>`).join('');
    const dup = '<a href="https://user0:pw@evil.test/">again</a>'.repeat(5);
    const site = liveSite({
      'GET https://site.test/': { status: 200, data: `${unsafe}${dup}<a href="/p1">p1</a>` },
      'GET https://site.test/p1': { status: 200, data: `${unsafe}` },
    });
    const all = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency: 3 }, site.deps);
    expect(all.unverifiableLinkCount).toBe(6);
    expect(all.truncated).toBe(false);
    const capped = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, maxLinks: 3 }, liveSite({
      'GET https://site.test/': { status: 200, data: unsafe },
    }).deps);
    expect(capped.unverifiableLinkCount).toBe(3);
    expect(capped.truncated).toBe(true);
  });

  it('lists the same "found on" pages, and the same sorted lists, whatever order the pages finish in', async () => {
    const routes: Record<string, Route> = {
      'GET https://site.test/': { status: 200, data: Array.from({ length: 9 }, (_v, i) => `<a href="/n${8 - i}">n</a>`).join('') + '<a href="https://zz.test/b">b</a><a href="https://aa.test/b">b</a>' },
      'GET https://site.test/gone': { status: 404 },
      'HEAD https://zz.test/b': { status: 503 }, 'GET https://zz.test/b': { status: 503 },
      'HEAD https://aa.test/b': { status: 503 }, 'GET https://aa.test/b': { status: 503 },
    };
    for (let i = 0; i < 9; i++) routes[`GET https://site.test/n${i}`] = { status: 200, ticks: 9 - i, data: '<a href="/gone">gone</a>' };
    const sequential = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0 }, liveSite(routes).deps);
    const parallel = await crawlWebsiteLinks('https://site.test/', { requestDelayMs: 0, concurrency: 3 }, liveSite(routes).deps);
    expect(parallel).toEqual(sequential);
    expect(parallel.brokenLinks[0].foundOn).toEqual(['https://site.test/n0', 'https://site.test/n1', 'https://site.test/n2', 'https://site.test/n3', 'https://site.test/n4']);
    expect(parallel.unverifiableLinks.map((link) => link.url)).toEqual(['https://aa.test/b', 'https://zz.test/b']);
  });
});
