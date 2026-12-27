/**
 * ENG-3865: a LinkedIn post never makes the server open an address inside our own network, neither for its media nor for its link preview.
 * DNS, the HTTP client and the browser are mocked; the guard and the proxy are real.
 */
import http from 'http';
import net, { AddressInfo } from 'net';
import { Readable } from 'stream';

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockLaunch = jest.fn();
jest.mock('axios', () => {
  const api = { get: (...a: unknown[]) => mockGet(...a), put: jest.fn(), post: jest.fn(), create: () => ({ post: (...a: unknown[]) => mockPost(...a), get: jest.fn() }) };
  return { __esModule: true, default: api, ...api };
});
jest.mock('dns/promises', () => ({
  lookup: async (host: string) => {
    if (host.startsWith('[')) throw new Error('ENOTFOUND'); // what DNS says to an IPv6 literal in brackets
    return [{ address: host.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }];
  },
}));
jest.mock('puppeteer-core', () => ({ __esModule: true, default: { launch: (...a: unknown[]) => mockLaunch(...a) } }));
jest.mock('fs', () => ({ ...jest.requireActual('fs'), existsSync: () => true }));

import { LinkedInService } from '../services/linkedInService';
import { CALLER_URL_BLOCKED_MESSAGE } from '../utils/callerUrlFetch';
import { startPublicOnlyProxy } from '../utils/publicOnlyProxy';

const INSIDE = ['http://169.254.169.254/latest/meta-data', 'http://localhost:6379/latest/meta-data', 'https://inside.example.com/latest/meta-data'];
const REDIRECT = { status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' };
const postWith = async (link: string) => {
  await new LinkedInService().createPost('t', 'urn:li:person:1', `Read ${link}`);
  return mockPost.mock.calls[0][1].content.article;
};

beforeEach(() => {
  jest.resetAllMocks();
  mockPost.mockResolvedValue({ headers: { 'x-restli-id': 'urn:li:share:1' }, data: {} });
});

describe('media of a post', () => {
  const upload = (url: string) => new LinkedInService().uploadMediaFromUrl('t', 'urn:li:person:1', url);

  it.each(INSIDE)('does not request %s', async (url) => {
    await expect(upload(url)).rejects.toThrow(CALLER_URL_BLOCKED_MESSAGE);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to one', async () => {
    mockGet.mockResolvedValue(REDIRECT);
    await expect(upload('https://example.com/a.png')).rejects.toThrow(CALLER_URL_BLOCKED_MESSAGE);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('keeps the time limits, and takes a picture S3 labels aws-chunked', async () => {
    mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png', 'content-encoding': 'aws-chunked' }, data: Readable.from([Buffer.from('png')]) });
    mockPost.mockResolvedValue({ data: { value: { uploadUrl: 'https://up', image: 'urn:li:image:1' } } });
    await expect(upload('https://example.com/a.png')).resolves.toBe('urn:li:image:1');
    expect(mockGet.mock.calls[0][1]).toMatchObject({ timeout: 30000, maxRedirects: 0 });
  });
});

describe('link preview of a post', () => {
  it.each(INSIDE)('publishes without opening %s', async (url) => {
    expect(await postWith(url)).toEqual({ source: url, title: 'Meta Data' });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockLaunch).not.toHaveBeenCalled();
  });

  it('publishes without following a redirect to one', async () => {
    mockGet.mockResolvedValue(REDIRECT);
    expect(await postWith('https://example.com/my-page')).toEqual({ source: 'https://example.com/my-page', title: 'My Page' });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockLaunch).not.toHaveBeenCalled();
  });

  it('tries both user agents, then the browser behind the proxy', async () => {
    mockGet.mockRejectedValue(new Error('Request failed with status code 403'));
    const page = { setUserAgent: jest.fn(), goto: jest.fn(), evaluate: jest.fn().mockResolvedValue({ title: 'From the browser' }) };
    const close = jest.fn().mockResolvedValue(undefined);
    mockLaunch.mockResolvedValue({ newPage: async () => page, close });
    expect((await postWith('https://example.com/my-page')).title).toBe('From the browser');
    expect(mockGet.mock.calls.map((c) => c[1].headers['User-Agent'])).toEqual([expect.stringContaining('facebookexternalhit'), expect.stringContaining('Chrome')]);
    const args: string[] = mockLaunch.mock.calls[0][0].args;
    expect(args).toEqual(expect.arrayContaining([expect.stringMatching(/^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/), '--proxy-bypass-list=<-loopback>', '--webrtc-ip-handling-policy=disable_non_proxied_udp']));
    expect(close).toHaveBeenCalled();
    // The proxy is gone with the browser.
    const port = Number(args.find((a) => a.startsWith('--proxy-server'))!.split(':').pop());
    await expect(new Promise((resolve, reject) => net.connect(port, '127.0.0.1', () => resolve('open')).on('error', reject))).rejects.toThrow();
  });
});

describe('the proxy of the browser', () => {
  let site: http.Server;
  let sitePort: number;
  const seen: string[] = [];
  beforeAll(async () => {
    site = http.createServer((req, res) => { seen.push(`${req.headers.host}${req.url}`); res.end('hello'); });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    sitePort = (site.address() as AddressInfo).port;
  });
  afterAll(() => { site.close(); site.closeAllConnections(); });
  beforeEach(() => { seen.length = 0; });

  const portOf = (p: { chromeArgs: string[] }) => Number(p.chromeArgs[0].split(':').pop());
  const get = (port: number, url: string) => new Promise<{ status?: number; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host: new URL(url).host } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  /** Asks for a tunnel, sends a plain request through it, returns everything that came back. */
  const tunnel = (port: number, target: string) => new Promise<string>((resolve, reject) => {
    let text = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    socket.on('data', (c) => {
      const first = !text;
      text += c;
      if (first && text.startsWith('HTTP/1.1 200')) socket.write('GET /tunnel HTTP/1.1\r\nHost: site\r\nConnection: close\r\n\r\n');
    });
    socket.on('close', () => resolve(text)).on('error', reject);
  });

  it('refuses addresses inside our network, for pages and for tunnels', async () => {
    const proxy = await startPublicOnlyProxy();
    try {
      for (const host of [`127.0.0.1:${sitePort}`, `localhost:${sitePort}`, 'inside.example.com', '169.254.169.254', `[::1]:${sitePort}`]) {
        expect((await get(portOf(proxy), `http://${host}/`)).status).toBe(403);
        expect(await tunnel(portOf(proxy), host)).toContain('403 Forbidden');
      }
      expect(seen).toEqual([]);
    } finally { proxy.close(); }
  });

  it('ends open tunnels when it is closed, and opens none after that', async () => {
    let answerDns = () => undefined as void;
    const asked = { count: 0 };
    const proxy = await startPublicOnlyProxy(async (url) => {
      asked.count += 1;
      if (url.includes('slow')) await new Promise<void>((resolve) => { answerDns = resolve; });
      return { hostname: 'x', address: '127.0.0.1', family: 4 };
    });
    const connected = jest.fn();
    site.on('connection', connected);
    const open = (target: string) => {
      const socket = net.connect(portOf(proxy), '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
      return { ready: new Promise((resolve) => socket.once('data', resolve)), closed: new Promise((resolve) => socket.on('error', () => undefined).once('close', resolve)) };
    };
    const tunnelled = open(`public.example:${sitePort}`);
    await tunnelled.ready;
    const waiting = open(`slow.example:${sitePort}`);
    while (asked.count < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    proxy.close();
    await Promise.all([tunnelled.closed, waiting.closed]);
    answerDns();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connected).toHaveBeenCalledTimes(1);
  });

  it('passes a public page and a tunnel on, to the address that was checked', async () => {
    const proxy = await startPublicOnlyProxy(async (url) => ({ hostname: new URL(url).hostname, address: '127.0.0.1', family: 4 }));
    try {
      expect(await get(portOf(proxy), `http://public.example:${sitePort}/a?b=1`)).toEqual({ status: 200, body: 'hello' });
      expect(await tunnel(portOf(proxy), `public.example:${sitePort}`)).toContain('hello');
      expect(seen).toEqual([`public.example:${sitePort}/a?b=1`, 'site/tunnel']);
    } finally { proxy.close(); }
  });
});
