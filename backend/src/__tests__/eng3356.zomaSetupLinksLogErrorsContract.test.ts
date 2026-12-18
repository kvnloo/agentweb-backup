/**
 * ENG-3356 (ENG-2912.y) — contract tests for Zoma setup links, the setup log, the shared
 * connect-page text and the Zoma not-ready error. Pure helpers only: no network, Meta or AWS call.
 */
import jwt from 'jsonwebtoken';
import {
  ZOMA_MCP_SETUP,
  ZOMA_REISSUE_WINDOW_SEC,
  makeZomaLinkCodec,
  zomaChainIat,
  zomaMayReissue,
  zomaMcpStateClaims,
  zomaStateIsFor,
} from '../mcp/zomaSetupLinks';
import { logZomaSetup, scrubReason, zomaSetupId } from '../mcp/zomaSetupLog';
import { ZOMA_AGENT_CONTINUES } from '../mcp/zomaPageText';
import { ZomaNotReadyError } from '../mcp/zomaErrors';

const DEVICE = 'a'.repeat(64);
const codec = makeZomaLinkCodec(() => 'root-secret');

describe('zomaSetupLinks', () => {
  it('round-trips a device-bound link for the same purpose only', () => {
    const token = codec.sign({ purpose: 'continue', zoma: DEVICE }, 60);
    expect(codec.verify(token, 'continue')).toMatchObject({ purpose: 'continue', zoma: DEVICE });
    expect(codec.verify(token, 'pick_meta_account')).toBeNull();
  });

  it('rejects missing, non-string, garbage and wrong-key tokens', () => {
    const token = codec.sign({ purpose: 'continue', zoma: DEVICE }, 60);
    for (const bad of [undefined, null, '', 42, {}, 'not.a.jwt']) expect(codec.verify(bad, 'continue')).toBeNull();
    expect(makeZomaLinkCodec(() => 'other').verify(token, 'continue')).toBeNull();
  });

  it('never accepts a token signed with the raw root secret (AgentWeb auth token)', () => {
    const raw = jwt.sign({ purpose: 'continue', zoma: DEVICE }, 'root-secret', { algorithm: 'HS256' });
    expect(codec.verify(raw, 'continue')).toBeNull();
  });

  it('rejects an expired link', () => {
    const token = codec.sign({ purpose: 'continue', zoma: DEVICE }, -10);
    expect(codec.verify(token, 'continue')).toBeNull();
  });

  it('requires a uid on MCP links and a 64-hex device id otherwise', () => {
    expect(codec.verify(codec.sign({ purpose: 'continue', zoma: ZOMA_MCP_SETUP, uid: 'u1' }, 60), 'continue')).toMatchObject({ uid: 'u1' });
    expect(codec.verify(codec.sign({ purpose: 'continue', zoma: ZOMA_MCP_SETUP }, 60), 'continue')).toBeNull();
    expect(codec.verify(codec.sign({ purpose: 'continue', zoma: ZOMA_MCP_SETUP, uid: '' }, 60), 'continue')).toBeNull();
    expect(codec.verify(codec.sign({ purpose: 'continue', zoma: 'short' }, 60), 'continue')).toBeNull();
  });

  it('mints platform-scoped MCP state claims and checks them', () => {
    expect(zomaMcpStateClaims('meta')).toEqual({ zoma: ZOMA_MCP_SETUP, zomaPlatform: 'meta' });
    expect(zomaMcpStateClaims('google_ads', 100)).toEqual({ zoma: ZOMA_MCP_SETUP, zomaPlatform: 'google_ads', chainIat: 100 });
    expect(zomaStateIsFor('meta', { zomaPlatform: 'meta' })).toBe(true);
    expect(zomaStateIsFor('meta', { zomaPlatform: 'linkedin_ads' })).toBe(false);
    expect(zomaStateIsFor('meta', {})).toBe(true);
  });

  it('dates a chain and bounds re-issue to the window', () => {
    expect(zomaChainIat({ iat: 10, chainIat: 5 })).toBe(5);
    expect(zomaChainIat({ iat: 10 })).toBe(10);
    expect(zomaChainIat({ iat: '10' })).toBeUndefined();
    expect(zomaMayReissue(undefined, 0)).toBe(false);
    expect(zomaMayReissue(1000, (1000 + ZOMA_REISSUE_WINDOW_SEC - 1) * 1000)).toBe(true);
    expect(zomaMayReissue(1000, (1000 + ZOMA_REISSUE_WINDOW_SEC) * 1000)).toBe(false);
  });
});

describe('zomaSetupLog', () => {
  afterEach(() => jest.restoreAllMocks());

  it('derives a stable, short, one-way setup id', () => {
    expect(zomaSetupId(DEVICE)).toMatch(/^[0-9a-f]{12}$/);
    expect(zomaSetupId(DEVICE)).toBe(zomaSetupId(DEVICE));
    expect(zomaSetupId(DEVICE)).not.toBe(zomaSetupId('b'.repeat(64)));
    expect(DEVICE).not.toContain(zomaSetupId(DEVICE));
  });

  it('redacts tokens and secrets from free-text reasons', () => {
    const leaky = [
      'zoma_abcDEF123',
      'sk_live_abcdef123456',
      'cus_ABCDEFGH1234',
      'EA' + 'x'.repeat(30),
      'eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl',
      'https://x?code=SECRETCODE&state=SECRETSTATE',
    ].join(' ');
    const out = scrubReason(leaky)!;
    for (const s of ['abcDEF123', 'abcdef123456', 'ABCDEFGH1234', 'x'.repeat(30), 'c2lnbmF0dXJl', 'SECRETCODE', 'SECRETSTATE']) {
      expect(out).not.toContain(s);
    }
    expect(out).toContain('code=[redacted]');
  });

  it('handles empty, Error and oversized reasons', () => {
    expect(scrubReason(undefined)).toBeUndefined();
    expect(scrubReason(null)).toBeUndefined();
    expect(scrubReason('')).toBeUndefined();
    expect(scrubReason(new Error('boom zoma_tok'))).toBe('boom [redacted]');
    expect(scrubReason('y'.repeat(1000))).toHaveLength(200);
  });

  it('emits one structured JSON line with no raw device id', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const event = logZomaSetup({ deviceId: DEVICE, userId: 'u1', step: 'meta_connect', outcome: 'failed', reason: 'token=abc' });
    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0][0]);
    expect(line).not.toContain(DEVICE);
    expect(JSON.parse(line)).toEqual({
      event: 'zoma_setup',
      ts: event.at,
      setup_id: zomaSetupId(DEVICE),
      user_id: 'u1',
      step: 'meta_connect',
      outcome: 'failed',
      reason: 'token=[redacted]',
    });
  });

  it('omits optional fields when absent', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    logZomaSetup({ step: 's', outcome: 'ok' });
    expect(Object.keys(JSON.parse(String(spy.mock.calls[0][0]))).sort()).toEqual(['event', 'outcome', 'step', 'ts']);
  });
});

describe('zomaPageText', () => {
  it('tells the user they can close the tab and how to recover', () => {
    expect(ZOMA_AGENT_CONTINUES).toContain('close this tab');
    expect(ZOMA_AGENT_CONTINUES).toContain('Check my Zoma setup');
    expect(ZOMA_AGENT_CONTINUES).not.toMatch(/[<>]/);
  });
});

describe('zomaErrors', () => {
  it('is a named Error carrying the readable message', () => {
    const err = new ZomaNotReadyError('Connect Meta first');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ZomaNotReadyError);
    expect(err.name).toBe('ZomaNotReadyError');
    expect(err.message).toBe('Connect Meta first');
  });
});
