/** DNS and the HTTP client are mocked; the address guard (utils/callerUrlFetch, utils/ssrfGuard) is real. */
const mockGet = jest.fn();
const mockLookup = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock('dns/promises', () => ({ lookup: (...a: unknown[]) => mockLookup(...a) }));

import { fetchAndExtract, fetchTopPages } from '../services/webContentFetcher';

const page = (html: string, type = 'text/html; charset=utf-8') => ({ status: 200, headers: { 'content-type': type }, data: Buffer.from(html) });

beforeEach(() => {
  mockGet.mockReset();
  mockLookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

describe('fetchAndExtract', () => {
  it('extracts title and main text from a basic HTML page', async () => {
    mockGet.mockResolvedValue(page(
      `<html><head><title>Acme Corp</title></head>
       <body><nav>Home</nav><main><h1>Acme</h1><p>Acme is a Series B SaaS startup with 200 employees.</p></main><footer>Contact</footer></body></html>`
    ));

    const r = await fetchAndExtract('https://acme.com/about');
    expect(r!.title).toBe('Acme Corp');
    expect(r!.text).toContain('Series B SaaS startup');
    // Nav and footer should be stripped
    expect(r!.text).not.toContain('Contact');
    expect(mockGet.mock.calls[0][1]).toMatchObject({ timeout: 5000, headers: { 'User-Agent': expect.stringContaining('AgentWebEnrichBot'), Accept: 'text/html' } });
  });

  it('returns null for known-skip domains (linkedin, login walls)', async () => {
    expect(await fetchAndExtract('https://linkedin.com/in/whoever')).toBeNull();
    expect(await fetchAndExtract('https://login.microsoftonline.com/foo')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('returns null for non-HTML content', async () => {
    mockGet.mockResolvedValue(page('{"a":"some text"}', 'application/json'));
    expect(await fetchAndExtract('https://api.example.com/data.json')).toBeNull();
  });

  it('returns null when HTTP response is not ok', async () => {
    mockGet.mockResolvedValue({ ...page('<html><body>Not found</body></html>'), status: 404 });
    expect(await fetchAndExtract('https://acme.com/missing')).toBeNull();
  });

  it('returns null when the request fails (network error / timeout)', async () => {
    mockGet.mockRejectedValue(new Error('network'));
    expect(await fetchAndExtract('https://acme.com/x')).toBeNull();
  });

  it('reads the first 1 MB of a larger page, and skips a page over 20 MB', async () => {
    mockGet.mockResolvedValueOnce(page(`<body>start<script>${'a'.repeat(1_000_000)}</script>end</body>`));
    const r = await fetchAndExtract('https://acme.com/large');
    expect(r!.text).toBe('start');
    expect(mockGet.mock.calls[0][1]).toMatchObject({ maxContentLength: 20 * 1024 * 1024 });
    mockGet.mockRejectedValueOnce(new Error('maxContentLength size of 20971520 exceeded'));
    expect(await fetchAndExtract('https://acme.com/huge')).toBeNull();
  });

  it('caps output at 4000 chars', async () => {
    mockGet.mockResolvedValue(page(`<html><body><main>${'lorem ipsum '.repeat(1000)}</main></body></html>`));
    const r = await fetchAndExtract('https://acme.com/long');
    expect(r!.text.length).toBe(4001); // 4000 + ellipsis
  });

  it('skips PDFs and images by URL extension', async () => {
    expect(await fetchAndExtract('https://acme.com/whitepaper.pdf')).toBeNull();
    expect(await fetchAndExtract('https://acme.com/logo.png')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });

  describe('SSRF defense', () => {
    it('rejects non-http(s) schemes', async () => {
      expect(await fetchAndExtract('file:///etc/passwd')).toBeNull();
      expect(await fetchAndExtract('ftp://internal/secret')).toBeNull();
      expect(await fetchAndExtract('gopher://x/_path')).toBeNull();
      expect(mockGet).not.toHaveBeenCalled();
    });

    it.each([
      'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8080/admin', 'http://10.0.0.5/internal', 'http://192.168.1.1/router',
      'http://172.16.0.1/internal', 'http://100.64.0.1/x', 'http://0.0.0.0/x', 'http://[::1]/loopback', 'http://[fd00::1]/x', 'http://[::ffff:10.0.0.5]/x',
    ])('rejects the private or reserved address %s', async (url) => {
      // A literal address resolves to itself.
      mockLookup.mockImplementation(async (host: string) => { const a = host.replace(/^\[|\]$/g, ''); return [{ address: a, family: a.includes(':') ? 6 : 4 }]; });
      expect(await fetchAndExtract(url)).toBeNull();
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('rejects hostnames that resolve to private IPs', async () => {
      mockLookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
      expect(await fetchAndExtract('https://evil.example.com/page')).toBeNull();
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('follows a redirect to a public page, not one to a private address', async () => {
      const to = (location: string) => ({ status: 302, headers: { location }, data: '' });
      mockGet.mockResolvedValueOnce(to('https://www.acme.com/')).mockResolvedValueOnce(page('<body>public page</body>'));
      expect((await fetchAndExtract('https://acme.com/'))!.text).toBe('public page');

      mockGet.mockReset().mockResolvedValue(to('http://169.254.169.254/latest/meta-data/'));
      expect(await fetchAndExtract('https://acme.com/')).toBeNull();
      expect(mockGet).toHaveBeenCalledTimes(1);
    });
  });
});

describe('fetchTopPages', () => {
  it('returns only successful pages, capped at topN', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes('b.com')) throw new Error('fail');
      return page(`<html><body><main>content of ${url}</main></body></html>`);
    });

    const pages = await fetchTopPages(['https://a.com', 'https://b.com', 'https://c.com'], 2);
    // https://c.com is past topN, only the first 2 are tried; one succeeds
    expect(pages.map((p) => p.text)).toEqual(['content of https://a.com']);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });
});
