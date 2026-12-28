/**
 * ENG-3862: publishing never requests a caller's address that leads inside our own network. DNS and the HTTP client are mocked; the
 * guard (utils/callerUrlFetch, utils/ssrfGuard) is real.
 */
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => {
  const api = { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a), put: jest.fn(), create: jest.fn() };
  return { __esModule: true, default: api, ...api };
});
jest.mock('dns/promises', () => ({
  lookup: async (host: string) => [{ address: host.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }],
}));

import { publishBlogArticle, repairBlogArticle } from '../emma/impl/blog';
import { publishBlogDirect } from '../controllers/blog';
import { YouTubeAdapter } from '../services/adapters/youtubeAdapter';
import { LinkedInService } from '../services/linkedInService';
import { CALLER_URL_BLOCKED_MESSAGE } from '../utils/callerUrlFetch';

const INSIDE = ['http://169.254.169.254/latest/meta-data/', 'http://localhost:6379/', 'https://inside.example.com/a.html'];
const channel: any = { account_id: 'c1', config: { account_type: 'channel', access_token: 't', expires_at: Date.now() + 3_600_000 }, access_token: 't' };

const viaDirect = async (url: string) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await publishBlogDirect({ user: { userId: 'u1' }, body: { blogHtmlUrl: url } } as any, res);
  return res.json.mock.calls[0][0];
};
const caught = (p: Promise<unknown>) => p.catch((e: Error) => ({ message: e.message }));
const PATHS: Array<[string, (url: string) => Promise<unknown>]> = [
  ['publish_blog_article', (url) => caught(publishBlogArticle('T', 'D', '', url, 'u1', ''))],
  ['repair_blog_article', (url) => caught(repairBlogArticle(url, 'u1', ''))],
  ['publishBlogDirect', viaDirect],
  ['a YouTube post', (url) => caught(new YouTubeAdapter().createPost(channel, 'text', [url], 'u1'))],
  ['a LinkedIn thumbnail', (url) => caught(new LinkedInService().uploadImageFromUrl('t', 'urn:li:person:1', url))],
];

beforeEach(() => jest.clearAllMocks());

describe.each(PATHS)('%s', (_name, run) => {
  it.each(INSIDE)('does not request %s', async (url) => {
    expect(JSON.stringify(await run(url))).toContain(CALLER_URL_BLOCKED_MESSAGE);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to one', async () => {
    mockGet.mockResolvedValue({ status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' });
    expect(JSON.stringify(await run('https://example.com/a'))).toContain(CALLER_URL_BLOCKED_MESSAGE);
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
  });
});

it('limits the size and the time of a YouTube video', async () => {
  mockGet.mockResolvedValue({ status: 200, headers: { 'content-length': String(2 ** 30 + 1) }, data: Buffer.from('v') });
  const result = await caught(new YouTubeAdapter().createPost(channel, 'text', ['https://example.com/v.mp4'], 'u1'));
  expect(JSON.stringify(result)).toContain('larger than');
  expect(mockGet.mock.calls[0][1]).toMatchObject({ maxContentLength: 2 ** 30 });
  expect(mockGet.mock.calls[0][1].timeout).toBeGreaterThan(9 * 60_000);
  expect(mockPost).not.toHaveBeenCalled();
});
