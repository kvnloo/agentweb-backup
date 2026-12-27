/**
 * ENG-3863: the brand logo and the picture of a Meta ad are never requested from an address inside our own network. DNS and the HTTP
 * clients are mocked; the guard (utils/callerUrlFetch, utils/ssrfGuard) is real.
 */
const mockGet = jest.fn();
const mockLookup = jest.fn();
const mockS3 = jest.fn();
jest.mock('axios', () => {
  const api = { get: (...a: unknown[]) => mockGet(...a), post: jest.fn(), create: jest.fn() };
  return { __esModule: true, default: api, ...api };
});
jest.mock('dns/promises', () => ({ lookup: (...a: unknown[]) => mockLookup(...a) }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3WithPath: (...a: unknown[]) => mockS3(...a) }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1' }; next(); } }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() }, taskDb: {}, orgDb: { getOrgById: jest.fn() } }));
jest.mock('../utils/secretsManager', () => ({ getMetaAccessToken: jest.fn().mockResolvedValue('t') }));
jest.mock('../services/metaService', () => ({ metaService: { uploadImage: jest.fn(), createAdCreative: jest.fn(), createAd: jest.fn() } }));
jest.mock('../services/metaAccountCredentials', () => ({
  getMetaAccountCredentials: jest.fn().mockResolvedValue({ accountId: '1', accessToken: 't' }),
  getConnectedMetaAccountsList: jest.fn().mockReturnValue([]),
}));

import express from 'express';
import request from 'supertest';
import metaRouter from '../routes/meta';
import metaV2Router from '../routes/metaV2';
import { metaService } from '../services/metaService';
import { userDb } from '../services/db';
import { classifyBrandLogoUrl, downloadBrandLogoToS3 } from '../services/agentMode/brandLogo';
import { CALLER_URL_BLOCKED_MESSAGE, fetchCallerImage } from '../utils/callerUrlFetch';

const app = express();
app.use(express.json());
app.use('/v2', metaV2Router);
app.use('/v1', metaRouter);

const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
const INSIDE = ['http://169.254.169.254/latest/meta-data/', 'http://localhost:6379/', 'https://inside.example.com/logo.png'];
const REDIRECT = { status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' };
const graph = jest.fn();

const viaV1 = async (url: string) => {
  const res = await request(app).post('/v1/create-ad').send({ imageUrl: url, campaignId: 'c', adSetId: 's', adName: 'n', pageId: 'p' });
  return [res.status, res.body.message];
};
const viaV2 = async (url: string) => {
  const res = await request(app).post('/v2/create-image-ad').send({ image_url: url, campaign_id: 'c', ad_set_id: 's', ad_name: 'n', page_id: 'p' });
  return [res.status, res.body.message];
};
const PATHS: Array<[string, (url: string) => Promise<unknown>, unknown]> = [
  ['downloadBrandLogoToS3', (url) => downloadBrandLogoToS3(url, 'u1'), { status: 'download-failed', detail: CALLER_URL_BLOCKED_MESSAGE }],
  ['classifyBrandLogoUrl', (url) => classifyBrandLogoUrl(url), 'broken'],
  ['the old create-ad route', viaV1, [400, CALLER_URL_BLOCKED_MESSAGE]],
  ['the v2 image ad route', viaV2, [400, CALLER_URL_BLOCKED_MESSAGE]],
];

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = graph as any;
  graph.mockResolvedValue({ ok: true, json: async () => ({ account_status: 1 }) });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'u1', adAccount: '1' });
  mockLookup.mockImplementation(async (host: string) => [{ address: host.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
  mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, data: PNG });
  mockS3.mockResolvedValue({ success: true, url: 'https://s3/logo.png' });
});

describe.each(PATHS)('%s', (_name, run, refused) => {
  it.each(INSIDE)('does not request %s', async (url) => {
    expect(await run(url)).toEqual(refused);
    expect(mockGet).not.toHaveBeenCalled();
    // Only Meta itself is asked with the plain client.
    for (const [asked] of graph.mock.calls) expect(asked).toMatch(/^https:\/\/graph\.facebook\.com\//);
  });

  it('does not follow a redirect to one', async () => {
    mockGet.mockResolvedValue(REDIRECT);
    expect(await run('https://example.com/logo.png')).toEqual(refused);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe('a public logo', () => {
  it('is stored, asked for with the user agent of the image tools', async () => {
    expect(await downloadBrandLogoToS3('https://example.com/logo.png', 'u1')).toEqual({ status: 'uploaded', url: 'https://s3/logo.png' });
    expect(await classifyBrandLogoUrl('https://example.com/logo.png')).toBe('usable');
    for (const [, config] of mockGet.mock.calls) expect(config.headers['User-Agent']).toContain('AgentWeb/1.0');
  });

  it('may be written into the page as data:', async () => {
    const inline = `data:image/png;base64,${PNG.toString('base64')}`;
    expect(await downloadBrandLogoToS3(inline, 'u1')).toMatchObject({ status: 'uploaded' });
    expect(mockS3.mock.calls[0].slice(0, 3)).toEqual([PNG, 'logo.png', 'image/png']);
    expect(await classifyBrandLogoUrl(inline)).toBe('usable');
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('is broken when it is gone, unknown when the check itself fails', async () => {
    const answer = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
    mockGet.mockRejectedValueOnce(answer(404));
    expect(await classifyBrandLogoUrl('https://example.com/logo.png')).toBe('broken');
    mockGet.mockRejectedValueOnce(answer(503));
    expect(await classifyBrandLogoUrl('https://example.com/logo.png')).toBe('unknown');
    mockLookup.mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN example.com'));
    expect(await classifyBrandLogoUrl('https://example.com/logo.png')).toBe('unknown');
  });
});

it('decodes the ways a data: picture can be written, and refuses one without a comma at once', async () => {
  const read = async (url: string) => { const { buffer, contentType } = await fetchCallerImage(url, { tool: 't' }); return [buffer.toString('hex'), contentType]; };
  const hex = PNG.toString('hex');
  expect(await read(`data:image/png;base64,${PNG.toString('base64')}`)).toEqual([hex, 'image/png']);
  expect(await read(`data:image/png;base64,${encodeURIComponent(PNG.toString('base64'))}`)).toEqual([hex, 'image/png']);
  expect(await read(`data:image/png; base64,${PNG.toString('base64')}`)).toEqual([hex, 'image/png']);
  expect(await read(`data:image/png,${hex.replace(/../g, '%$&')}`)).toEqual([hex, 'image/png']);
  expect(await read('data:image/svg+xml;charset=utf-8,<svg>é%C3%A9,</svg>')).toEqual([Buffer.from('<svg>éé,</svg>').toString('hex'), 'image/svg+xml']);
  const started = Date.now();
  await expect(read(`data:${'a'.repeat(1_000_000)}`)).rejects.toThrow(CALLER_URL_BLOCKED_MESSAGE);
  expect(Date.now() - started).toBeLessThan(1000);
});

it('decodes a 50 MB percent-escaped picture without running out of time or memory', async () => {
  const count = Math.floor((50 * 1024 * 1024) / 3);
  const started = Date.now();
  const { buffer } = await fetchCallerImage(`data:image/png,${'%41'.repeat(count)}`, { tool: 't' });
  expect(Date.now() - started).toBeLessThan(5000);
  expect([buffer.length, buffer[0], buffer[count - 1]]).toEqual([count, 0x41, 0x41]);
  // An escape that is cut off or isn't hex stays as it is.
  expect((await fetchCallerImage('data:image/png,%4g%zz%41%4', { tool: 't' })).buffer.toString()).toBe('%4g%zzA%4');
});

it('hands a public ad picture to Meta, and names the status of one that is gone', async () => {
  (metaService.uploadImage as jest.Mock).mockResolvedValue({ hash: 'h' });
  await viaV2('https://example.com/ad.png');
  expect(metaService.uploadImage).toHaveBeenCalledWith('1', 't', 'ad.png', PNG);
  mockGet.mockRejectedValueOnce(Object.assign(new Error('x'), { response: { status: 404 } }));
  expect(await viaV2('https://example.com/ad.png')).toEqual([400, 'Failed to download image from https://example.com/ad.png: 404']);
  mockGet.mockRejectedValueOnce(Object.assign(new Error('x'), { response: { status: 404 } }));
  expect(await viaV1('https://example.com/ad.png')).toEqual([400, 'Failed to download image from https://example.com/ad.png: 404']);
});
