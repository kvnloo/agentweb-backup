/**
 * C-suite: an agent that runs Zoma's device setup can pass the `aim_code` tracking code from the link the user arrived from.
 *  - POST /api/zoma/setup accepts an optional aim_code (body or query); a safe token rides on the device item
 *  - the browser step's OAuth authorize URL carries it unchanged (the authorize route forwards it to the consent page,
 *    which hands it to registration -> recordSignupAttribution)
 *  - a malformed code is dropped and never rejects setup (fail-open)
 *  - the not-connected message and the served skill.md tell agents to pass it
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

import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { beginVerification, startSetup, type ZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import type { ZomaDeviceRecord } from '../mcp/zomaDeviceStore';
import { createZomaRouter } from '../routes/zoma';
import { zomaNotConnectedMessage, zomaSkillDoc } from '../routes/metaToolkit';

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

  it('the served skill.md documents aim_code on the setup step', () => {
    const doc = zomaSkillDoc(fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8'));
    expect(doc).toContain('Optional `aim_code`: the tracking code from the link the user arrived from');
    expect(doc).toContain('Pass it unchanged');
  });
});
