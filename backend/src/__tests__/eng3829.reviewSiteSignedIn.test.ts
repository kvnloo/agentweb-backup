/**
 * ENG-3829: a signed-in caller of emma_review_site is counted by user, never by the limits for strangers (ENG-1034), and is never told
 * to connect an account. Runs the registered handler; network and DNS are replaced.
 */
jest.mock('../utils/ssrfGuard', () => ({
  ...jest.requireActual('../utils/ssrfGuard'),
  fetchBufferFollowingRedirects: jest.fn(),
}));

import { fetchBufferFollowingRedirects, SsrfBlockedError } from '../utils/ssrfGuard';
import { mcpToolRegistry } from '../mcp/server/registry';
import { anonymousToolLimiter, PER_IP_LIMIT_DEFAULT } from '../mcp/server/anonymousToolLimits';
import { SIGNED_IN_REVIEW_GUARD } from '../mcp/server/reviewSiteTool';

const fetchPage = fetchBufferFollowingRedirects as jest.Mock;
const PAGE = { buffer: Buffer.from('<title>Acme payroll for teams</title>'), contentType: 'text/html', finalUrl: 'https://example.com/' };
const IP = '203.0.113.9';

async function call(userId: string | undefined, url = 'https://example.com/') {
  const result: any = await mcpToolRegistry.execute('emma_review_site', { url }, { userId, clientIp: IP } as any);
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  anonymousToolLimiter.reset();
  SIGNED_IN_REVIEW_GUARD.reset();
  fetchPage.mockReset().mockResolvedValue(PAGE);
});

it('a signed-in caller goes past the limit for strangers and does not use it up', async () => {
  for (let i = 0; i <= PER_IP_LIMIT_DEFAULT; i++) expect((await call('user-1')).status).toBe('ok');
  for (let i = 0; i < PER_IP_LIMIT_DEFAULT; i++) expect((await call('anon_s1')).status).toBe('ok');
});

it('a signed-in caller is not held up by strangers who spent the limit of the same address', async () => {
  for (let i = 0; i < PER_IP_LIMIT_DEFAULT; i++) await call('anon_s1');
  expect((await call('anon_s1')).status).toBe('rate_limited');
  expect((await call('user-1')).status).toBe('ok');
});

it('a signed-in caller has an own hourly limit, per user and not per address, without a word about connecting', async () => {
  for (let i = 0; i < SIGNED_IN_REVIEW_GUARD.perHour; i++) await call('user-1');
  fetchPage.mockClear();
  const refused = await call('user-1');
  expect(refused).toMatchObject({ status: 'rate_limited', scope: 'user', error: expect.stringMatching(/in the last hour.*Try again in \d+ seconds/) });
  expect(refused.error).not.toMatch(/connect|sign.?in|account/i);
  expect(fetchPage).not.toHaveBeenCalled();
  expect((await call('user-2')).status).toBe('ok');
});

it('reviews of one user may run side by side up to the cap, and every slot is given back, also after a failure', async () => {
  let release!: (page: typeof PAGE) => void;
  fetchPage.mockReturnValue(new Promise((resolve) => { release = resolve; }));
  const running = Array.from({ length: SIGNED_IN_REVIEW_GUARD.perCaller }, () => call('user-1'));
  expect(await call('user-1')).toMatchObject({ status: 'rate_limited', scope: 'user' });
  release(PAGE);
  expect((await Promise.all(running)).map((r) => r.status)).toEqual(running.map(() => 'ok'));
  fetchPage.mockRejectedValue(new Error('socket hang up'));
  expect((await call('user-1')).status).toBe('failed');
  expect(SIGNED_IN_REVIEW_GUARD.inFlight).toBe(0);
  expect(SIGNED_IN_REVIEW_GUARD.callers.size).toBe(0);
});

it.each([undefined, '', 'anon_s1'])('a caller without an account (%p) keeps the limits and the text of ENG-1034', async (userId) => {
  for (let i = 0; i < PER_IP_LIMIT_DEFAULT; i++) expect((await call(userId)).status).toBe('ok');
  expect(await call(userId)).toMatchObject({ status: 'rate_limited', scope: 'ip', error: expect.stringMatching(/Connect an AgentWeb account/) });
  expect(SIGNED_IN_REVIEW_GUARD.recent.size).toBe(0);
});

it.each(['user-1', 'anon_s1'])('private addresses and other ports stay refused for %s', async (userId) => {
  fetchPage.mockRejectedValue(new SsrfBlockedError('private'));
  expect((await call(userId, 'https://internal.example.com/')).status).toBe('refused');
  fetchPage.mockClear();
  for (const url of ['https://example.com:22/', 'file:///etc/passwd']) expect((await call(userId, url)).status).toBe('refused');
  expect(fetchPage).not.toHaveBeenCalled();
});
