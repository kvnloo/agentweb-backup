/**
 * ENG-3657: an X or LinkedIn Ads request from Zoma that gets no answer ends after 30 seconds, with an unknown outcome.
 * Real clients and real HTTP against a local server that stalls; only the address and the length of the wait are changed.
 */
const mockLimits: Array<number | undefined> = [];
let mockBase = '';
jest.mock('axios', () => {
  const real = jest.requireActual('axios');
  const send = (config: any) => {
    mockLimits.push(config.timeout);
    // Without a limit the real client would wait forever, so the test gives up for it.
    return config.timeout ? real({ ...config, url: `${mockBase}/`, timeout: 60, proxy: false }) : Promise.reject(new Error('no limit was set'));
  };
  return Object.assign(send, { post: (url: string, data: unknown, config: any) => send({ ...config, url, data, method: 'POST' }) });
});

import http from 'http';
import type { AddressInfo } from 'net';
import { callLinkedIn, classifyLinkedInFailure, type LinkedInAdsSession } from '../mcp/linkedInAdsCall';
import { defaultLinkedInTokenDeps } from '../services/linkedInAdsCredentials';
import * as linkedIn from '../services/linkedInAdsService';
import { xAccessToken, xAdsFailureReason, xAdsRequest } from '../services/xAdsClient';

const credentials = { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' };
const session: LinkedInAdsSession = { accountId: '5001', accessToken: 'tok', currency: 'USD' };
let answer: 'nothing' | 'half' | 'all' = 'nothing';
let server: http.Server;
let xLimits: number[];

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    if (answer === 'nothing') return;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (answer === 'half') res.write('{"data":');
    else res.end('{"data":[{"id":"c1"}],"elements":[]}');
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  mockBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => { server.close(done); });
});

beforeEach(() => {
  mockLimits.length = 0;
  xLimits = [];
  const realFetch = global.fetch;
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { xLimits.push(ms); return realTimeout(answer === 'all' ? ms : 60); });
  jest.spyOn(global, 'fetch').mockImplementation(((_url: string, init: any) => (init.signal
    ? realFetch(`${mockBase}/`, init) : Promise.resolve({ status: 200, text: async () => 'no limit was set' }))) as any);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('X', () => {
  it.each(['nothing', 'half'] as const)('a change that gets %s back ends with an unknown outcome', async (kind) => {
    answer = kind;
    const error = await xAdsRequest({ method: 'PUT', path: '/accounts/a/campaigns/c', credentials }).catch((e) => e);
    expect(error).toMatchObject({ name: 'XAdsApiError', status: 0 });
    expect(xAdsFailureReason(error)).toEqual({ errorCode: 'no_response', code: undefined });
    expect(xLimits).toEqual([30_000]);
  });

  it('a sign-in step ends too', async () => {
    answer = 'half';
    await expect(xAccessToken(credentials, credentials, 'v')).rejects.toMatchObject({ name: 'XAdsApiError', status: 0 });
  });

  it('an answer in time is read as before', async () => {
    answer = 'all';
    expect(await xAdsRequest({ path: '/accounts', credentials })).toMatchObject({ data: [{ id: 'c1' }] });
  });
});

describe('LinkedIn', () => {
  it.each<[string, (token: string) => Promise<linkedIn.LinkedInAdsApiResult>]>([
    ['a read', (t) => linkedIn.listCampaigns(t, '5001')],
    ['a create', (t) => linkedIn.createCampaignGroup(t, '5001', { name: 'G', run_schedule_start: 1_800_000_000_000 })],
    ['a status change', (t) => linkedIn.updateCreativeStatus(t, '5001', '7', 'PAUSED')],
  ])('%s without an answer ends with an unknown outcome', async (_name, fn) => {
    answer = 'nothing';
    const result = await callLinkedIn(session, fn);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('timeout') });
    expect(classifyLinkedInFailure(result)).toBe('outcome_unknown');
    expect(mockLimits).toEqual([30_000]);
  });

  it('an answer that stops halfway ends too', async () => {
    answer = 'half';
    const result = await callLinkedIn(session, (t) => linkedIn.listCampaigns(t, '5001'));
    expect(result.success).toBe(false);
    expect(classifyLinkedInFailure(result)).toBe('outcome_unknown');
  });

  it('a login renewal ends, so it cannot block the account', async () => {
    answer = 'nothing';
    await expect(defaultLinkedInTokenDeps.refresh('r', 'ci', 'cs')).rejects.toThrow('timeout');
    expect(mockLimits).toEqual([30_000]);
  });

  it('an answer in time is read as before', async () => {
    answer = 'all';
    expect(await callLinkedIn(session, (t) => linkedIn.listCampaigns(t, '5001'))).toMatchObject({ success: true, data: { elements: [] } });
  });

  it("Emma's own calls still have no limit", async () => {
    await linkedIn.listCampaigns('tok', '5001');
    expect(mockLimits).toEqual([undefined]);
  });
});
