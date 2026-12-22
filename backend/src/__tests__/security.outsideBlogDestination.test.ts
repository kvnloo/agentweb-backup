/**
 * ENG-2840: a blog post an outside agent publishes goes only to the account's own CMS connection. Emma's in-product publish may use
 * AgentWeb's own blog and shared CMS credentials; none of those may take an outside agent's post.
 */
const mockSecrets: Record<string, string> = {};
const mockSetting = jest.fn();
const mockUser = jest.fn();

jest.mock('../utils/secretsManager', () => ({
  getSecret: jest.fn(async (name: string) => {
    if (!(name in mockSecrets)) throw new Error('ResourceNotFoundException');
    return mockSecrets[name];
  }),
  secretExists: jest.fn(async (name: string) => name in mockSecrets),
}));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: (...a: any[]) => mockSetting(...a) } }));
jest.mock('../services/db', () => ({ userDb: { getUserById: (...a: any[]) => mockUser(...a) } }));
jest.mock('axios');

import axios from 'axios';
import { publishWithResolvedBlogPublisher } from '../services/blogPublishers';

const http = axios as jest.Mocked<typeof axios>;
const input: any = { title: 'T', slug: 't', summary: 'S', bodyHtml: '<p>b</p>', categories: ['Other'], status: 'published', publishedAt: '2026-12-03T00:00:00.000Z' };
const webflow = (apiToken: string) => JSON.stringify({ apiToken, siteId: 'site', collectionId: 'col', categories: { Other: 'category-id' } });
const wordpress = (username: string) => JSON.stringify({ siteUrl: 'https://wp.test', username, applicationPassword: 'placeholder' });

/** Every request that left, as "url authorization". */
const sent = () => [http.post, http.get, http.patch, http.put].flatMap((fn: any) => fn.mock.calls.map((c: any[]) => `${c[0]} ${JSON.stringify(c.slice(1))}`));
const publish = (ownCmsOnly?: boolean) =>
  publishWithResolvedBlogPublisher(input, { userId: 'user-1', ownCmsOnly } as any).then((r) => JSON.stringify(r), (e: Error) => `THREW ${e.message}`);

const env = process.env.NODE_ENV === 'development' ? 'dev' : 'prod';
const payloadEnv = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';

beforeEach(() => {
  for (const name of Object.keys(mockSecrets)) delete mockSecrets[name];
  mockSecrets[`${payloadEnv}/AgentWeb/PayloadCMS`] = JSON.stringify({ PAYLOAD_PUBLISH_SECRET: 'placeholder-agentweb-blog' });
  mockSecrets[`${env}/AgentWeb/Webflow`] = webflow('placeholder-shared-webflow');
  mockSecrets[`${env}/AgentWeb/WordPress`] = wordpress('shared-wordpress-user');
  mockSetting.mockReset().mockResolvedValue(null);
  mockUser.mockReset().mockResolvedValue({ userId: 'user-1', cmsType: 'Webflow' });
  http.post.mockReset().mockResolvedValue({ data: { id: 'item-1' }, status: 200 } as any);
  http.get.mockReset().mockResolvedValue({ data: {}, status: 200 } as any);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('an outside agent publishing a blog post', () => {
  it.each(['Webflow', 'WordPress'])('with no %s connection of its own, sends nothing anywhere', async (cmsType) => {
    mockUser.mockResolvedValue({ userId: 'user-1', cmsType });
    expect(await publish(true)).toContain(`No ${cmsType} connection of your own`);
    expect(sent()).toEqual([]);
  });

  it('with settings that are incomplete, does not fall back to the shared connection', async () => {
    mockSetting.mockResolvedValue({ settingValue: JSON.stringify({ apiToken: 'placeholder-half' }) });
    expect(await publish(true)).toContain('No Webflow connection of your own');
    expect(sent()).toEqual([]);
  });

  it('with no CMS chosen, sends nothing', async () => {
    mockUser.mockResolvedValue({ userId: 'user-1' });
    expect(await publish(true)).toContain('CMS Type not configured');
    expect(sent()).toEqual([]);
  });

  it.each([
    ['a per-account secret', () => { mockSecrets[`${env}/AgentWeb/Webflow/user-1`] = webflow('placeholder-own-webflow'); }],
    ['saved settings', () => { mockSetting.mockResolvedValue({ settingValue: webflow('placeholder-own-webflow') }); }],
  ])('publishes with its own connection from %s', async (_label, connect) => {
    connect();
    await publish(true);
    const requests = sent().join('\n');
    expect(requests).toContain('placeholder-own-webflow');
    expect(requests).not.toContain('placeholder-shared-webflow');
    expect(requests).not.toContain('placeholder-agentweb-blog');
  });
});

describe("Emma's own publish is unchanged", () => {
  it("goes to AgentWeb's blog when that is configured", async () => {
    await publish();
    expect(sent().join('\n')).toContain('placeholder-agentweb-blog');
  });

  it('uses the shared connection when that blog is not configured and the account has none of its own', async () => {
    delete mockSecrets[`${payloadEnv}/AgentWeb/PayloadCMS`];
    await publish();
    expect(sent().join('\n')).toContain('placeholder-shared-webflow');
  });
});
