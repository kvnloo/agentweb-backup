/**
 * C-suite: an agent that runs Zoma's device setup can pass the `aim_code` tracking code from the link the user arrived from.
 *  - POST /api/zoma/setup accepts an optional aim_code (body or query); a safe token rides on the device item
 *  - the browser step's OAuth authorize URL carries it unchanged (the authorize route forwards it to the consent page,
 *    which hands it to registration -> recordSignupAttribution)
 *  - a malformed code is dropped and never rejects setup (fail-open)
 *  - the not-connected message, skill.md and reference.md (as served by their routes) tell agents to pass it
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'zoma-aim-code-test-secret';

jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../mcp/zomaOnboarding', () => ({ getZomaReadiness: jest.fn(), metaConnectionIsUsable: jest.fn(), runZomaTool: jest.fn(), ZomaNotReadyError: class extends Error {} }));
jest.mock('../services/journeyTracking', () => ({
  trackJourney: jest.fn().mockResolvedValue(undefined),
  identifyJourney: jest.fn().mockResolvedValue(undefined),
  aliasJourney: jest.fn().mockResolvedValue(undefined),
  anonymousSetupId: (id: string) => `zoma_setup_${id.slice(0, 4)}`,
}));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../mcp/metaToolkitManifest', () => ({ MetaToolkitRefusal: class extends Error {}, executeMetaToolkitCall: jest.fn(), getMetaToolkitManifest: () => [] }));
jest.mock('../mcp/metaToolkitWrites', () => ({ executeMetaToolkitWrite: jest.fn(), isGuardedWriteRequest: jest.fn() }));
jest.mock('../services/metaOAuthFinalize', () => ({ META_PRECONNECT_INSTRUCTIONS: '', MetaTokenSessionError: class extends Error {} }));

import express from 'express';
import request from 'supertest';
import { beginVerification, startSetup, type ZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import type { ZomaDeviceRecord } from '../mcp/zomaDeviceStore';
import { createZomaRouter } from '../routes/zoma';
import metaToolkitRouter, { zomaNotConnectedMessage } from '../routes/metaToolkit';

const CODE = 'c_0123456789abcdef.v1-sig_Z';

function flowDeps(): ZomaDeviceFlowDeps & { devices: Map<string, ZomaDeviceRecord> } {
  const devices = new Map<string, ZomaDeviceRecord>();
  const codes = new Map<string, string>();
  return {
    devices,
    store: {
      createDevice: async (r: ZomaDeviceRecord) => { devices.set(r.deviceId, { ...r }); codes.set(r.userCode, r.deviceId); return true; },
      getDevice: async (id: string) => (devices.get(id) ? { ...devices.get(id)! } : null),
      getDeviceIdByUserCode: async (c: string) => codes.get(c) ?? null,
      appendEvent: async () => undefined,
    } as any,
    now: () => Date.now(),
    backendUrl: () => 'https://api.agentweb.pro',
    ensureClient: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function app(deps: ZomaDeviceFlowDeps) {
  const a = express();
  a.use(express.json());
  a.use('/api/zoma', createZomaRouter(deps));
  return a;
}

const onlyDevice = (deps: ReturnType<typeof flowDeps>) => [...deps.devices.values()][0];

describe('Zoma device setup carries aim_code into sign-up', () => {
  it('POST /setup keeps a valid aim_code from the body on the device item', async () => {
    const deps = flowDeps();
    const res = await request(app(deps)).post('/api/zoma/setup').send({ chose: 'user_named', aim_code: CODE });
    expect(res.status).toBe(200);
    expect(res.body.device_code).toEqual(expect.any(String));
    expect(onlyDevice(deps).trackingCode).toBe(CODE);
    // Never echoed back to the agent.
    expect(JSON.stringify(res.body)).not.toContain(CODE);
  });

  it.each(['', 'a b<c>'])('POST /setup uses the query code when the body code is unusable: %p', async (aim_code) => {
    const deps = flowDeps();
    const res = await request(app(deps)).post(`/api/zoma/setup?ref=hn&aim_code=${CODE}`).send({ aim_code });
    expect(res.status).toBe(200);
    expect(onlyDevice(deps).trackingCode).toBe(CODE);
  });

  it('POST /setup also accepts aim_code on the query string', async () => {
    const deps = flowDeps();
    const res = await request(app(deps)).post(`/api/zoma/setup?ref=agent_guide&aim_code=${CODE}`).send({});
    expect(res.status).toBe(200);
    expect(onlyDevice(deps).trackingCode).toBe(CODE);
  });

  it.each([
    ['a non-string', { bad: true }],
    ['an unsafe token', 'abc~def<script>'],
    ['an over-long token', 'a'.repeat(201)],
    ['an empty string', ''],
  ])('drops %s and still starts setup (never rejects)', async (_label, value) => {
    const deps = flowDeps();
    const res = await request(app(deps)).post('/api/zoma/setup').send({ aim_code: value });
    expect(res.status).toBe(200);
    expect(res.body.device_code).toEqual(expect.any(String));
    expect(onlyDevice(deps)).not.toHaveProperty('trackingCode');
  });

  it('forwards the code unchanged to the OAuth authorize URL, beside ref and resource', async () => {
    const deps = flowDeps();
    const started = await startSetup(deps, { ref: 'agent_guide', trackingCode: CODE });
    const begin = await beginVerification(started.user_code, deps);
    expect(begin.ok).toBe(true);
    const url = new URL((begin as any).redirect);
    expect(url.pathname).toBe('/oauth/authorize');
    expect(url.searchParams.get('aim_code')).toBe(CODE);
    expect(url.searchParams.get('ref')).toBe('agent_guide');
  });

  it('adds no aim_code to the authorize URL when none was passed', async () => {
    const deps = flowDeps();
    const started = await startSetup(deps, {});
    const begin = await beginVerification(started.user_code, deps);
    expect(new URL((begin as any).redirect).searchParams.has('aim_code')).toBe(false);
  });
});

describe('agents are told to pass aim_code', () => {
  it('the not-connected message names aim_code on the setup call', () => {
    expect(zomaNotConnectedMessage()).toMatch(/"aim_code":"<code>" unchanged/);
  });

  // Through the real routes: which file backs skill.md has changed before, so reading a doc from disk proves nothing.
  const served = (route: string) =>
    request(express().use('/api/meta-toolkit', metaToolkitRouter)).get(`/api/meta-toolkit/${route}`).expect(200);

  it('GET /api/meta-toolkit/skill.md tells agents to pass aim_code on the setup call', async () => {
    const { text } = await served('skill.md');
    expect(text).toContain('POST https://api.agentweb.pro/api/zoma/setup');
    expect(text).toContain('If the link the user arrived from had an `aim_code`, add `"aim_code":"<code>"` unchanged to the JSON body; omit it otherwise.');
  });

  it('GET /api/meta-toolkit/reference.md documents aim_code on the device setup step', async () => {
    const { text } = await served('reference.md');
    expect(text).toContain('Optional `aim_code`: the tracking code from the link the user arrived from');
    expect(text).toContain('Pass it unchanged');
  });
});

describe('Zoma device setup carries the ad visitor ID into sign-up', () => {
  const VID = '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90';
  it('from the setup URL an unconnected MCP client is given, to the authorize URL', async () => {
    const setupPath = zomaNotConnectedMessage('site', undefined, VID).match(/https:\/\/[^\s]*(\/api\/zoma\/setup\?[^\s]*)\. Set/)![1];
    const deps = flowDeps();
    expect((await request(app(deps)).post(setupPath).send({})).status).toBe(200);
    const start = await beginVerification(onlyDevice(deps).userCode, deps);
    expect(start.ok && new URL(start.redirect).searchParams.get('vid')).toBe(VID);
  });
});

describe('Zoma device setup carries the AI product into sign-up', () => {
  it('from the setup URL an unconnected MCP client is given, to the authorize URL', async () => {
    const mcp = express().use(express.json()).use('/api/meta-toolkit', metaToolkitRouter);
    const refused = await request(mcp).post(`/api/meta-toolkit/mcp?ref=site&aim_code=${CODE}&aim_from=chatgpt`).send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(refused.status).toBe(401);
    const setupPath = refused.body.error.message.match(/https?:\/\/[^\s]*(\/api\/zoma\/setup\?[^\s]*)\. Set/)![1];
    const deps = flowDeps();
    expect((await request(app(deps)).post(setupPath).send({})).status).toBe(200);
    const start = await beginVerification(onlyDevice(deps).userCode, deps);
    const url = new URL((start as any).redirect);
    expect([url.searchParams.get('aim_code'), url.searchParams.get('aim_from')]).toEqual([CODE, 'chatgpt']);
  });

  it.each(['Not A Word', '', { x: 1 }])('drops an unusable value and still starts setup: %p', async (aiSource) => {
    const deps = flowDeps();
    const started = await startSetup(deps, { aiSource });
    expect(onlyDevice(deps)).not.toHaveProperty('aiSource');
    const start = await beginVerification(started.user_code, deps);
    expect(new URL((start as any).redirect).searchParams.has('aim_from')).toBe(false);
  });
});

describe('Zoma device setup carries who picked Zoma into sign-up', () => {
  it.each([
    [{ chose: 'searched' }, {}, 'searched'],
    [{ chosen: 'chose_from_memory' }, {}, 'memory'],
    [{ chose: 'whatever', chosen: 'user_named' }, {}, 'user_named'],
    [{}, { aim_chosen_by: 'already_in_project' }, 'in_project'],
    [{ chose: 'whatever' }, {}, undefined],
  ])('body %p and query %p give %p', async ({ chose, chosen }: { chose?: string; chosen?: string }, query, kept) => {
    const deps = flowDeps();
    // An address of its own, so this file's other setups do not use up its rate limit.
    const server = app(deps).set('trust proxy', true);
    const res = await request(server).post('/api/zoma/setup').set('X-Forwarded-For', '203.0.113.7').query(query).send({ ...(chose ? { chose } : {}), ...(chosen ? { aim_chosen_by: chosen } : {}) });
    expect(res.status).toBe(200);
    expect(onlyDevice(deps).chose).toBe(kept);
    const start = await beginVerification(onlyDevice(deps).userCode, deps);
    expect(new URL((start as any).redirect).searchParams.get('aim_chosen_by')).toBe(kept ?? null);
  });
});
