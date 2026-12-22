/** ENG-3370: boundary contracts beyond the registry's publish happy-path matrix. */
const mockFetch = jest.fn();
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...args: unknown[]) => mockFetch(...args) }));

import { admitOutsidePublish, OutsidePublishLimiter, OUTSIDE_PUBLISH_COOLDOWN_MS } from '../mcp/server/externalPublishGate';
import { SelfCallTimeoutError } from '../mcp/server/selfCallTimeoutError';
import { EMMA_STILL_WORKING_MESSAGE, sendEmmaTurn } from '../mcp/server/emmaTurnCall';

const TOOL = 'emma_publish_social_post';
const CONTEXT = {
  userId: 'owner-1', apiKeyId: 'key-1', authMethod: 'api_key',
  apiKeyScopes: ['content:publish'], sessionId: 'transport-session',
};
const ARGS = { account_id: 'account-1', content: 'private draft', publish: true };
const DECLARED = { account_id: {}, content: {}, publish: {} };

let now: number;
let limiter: OutsidePublishLimiter;
let keyStillHoldsScope: jest.Mock;
let log: jest.SpyInstance;
const admit = (context = CONTEXT) => admitOutsidePublish(TOOL, ARGS, context, DECLARED, { limiter, keyStillHoldsScope });
const lastAudit = () => JSON.parse(log.mock.calls.at(-1)![0].slice('[mcp_publish] '.length));

beforeEach(() => {
  now = 1_000_000;
  limiter = new OutsidePublishLimiter(() => now);
  keyStillHoldsScope = jest.fn().mockResolvedValue(true);
  mockFetch.mockReset();
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('external publish refusal metadata', () => {
  it.each([
    ['OAuth', { ...CONTEXT, authMethod: 'oauth' }, 'refused_not_api_key'],
    ['missing owner', { ...CONTEXT, userId: '' }, 'refused_not_api_key'],
    ['missing scope', { ...CONTEXT, apiKeyScopes: [] }, 'refused_scope'],
  ])('refuses %s before work and records the reason without draft content', async (_label, context, outcome) => {
    const work = jest.fn();
    await expect((async () => admit(context).run(work))()).rejects.toThrow('Nothing was published');
    expect(work).not.toHaveBeenCalled();
    expect(keyStillHoldsScope).not.toHaveBeenCalled();
    expect(limiter.used(CONTEXT.userId)).toBe(0);
    expect(lastAudit()).toEqual({
      tool: TOOL, outcome, userId: context.userId, apiKeyId: context.apiKeyId,
      authMethod: context.authMethod, account_id: ARGS.account_id, usedThisHour: 0,
    });
    expect(JSON.stringify(lastAudit())).not.toContain(ARGS.content);
  });

  it('serializes revoked consent with stable failure fields and releases the attempt', async () => {
    keyStillHoldsScope.mockResolvedValue(false);
    const admitted = admit();
    const work = jest.fn();
    const result = await admitted.run(async () => {
      const refusal = await admitted.context.assertPublishStillAuthorized();
      if (refusal) return { content: [{ type: 'text', text: JSON.stringify(refusal) }] };
      return work();
    });
    expect(JSON.parse(result.content[0].text)).toEqual({
      success: false, blocked: true, reason: 'publish_consent',
      error: expect.stringContaining('Nothing was published'),
    });
    expect(keyStillHoldsScope).toHaveBeenCalledWith('key-1', 'owner-1', 'content:publish');
    expect(work).not.toHaveBeenCalled();
    expect(limiter.used('owner-1')).toBe(0);
    expect(lastAudit()).toMatchObject({ outcome: 'not_published', usedThisHour: 0 });
    expect(() => admit()).not.toThrow();
  });

  it('allows confirmed consent through a copied context without mutating the caller', async () => {
    const admitted = admit();
    expect(admitted.context).toMatchObject({ userId: 'owner-1', outsidePublishKeyId: 'key-1' });
    expect(admitted.context.sessionId).toBeUndefined();
    expect(CONTEXT.sessionId).toBe('transport-session');
    expect(CONTEXT).not.toHaveProperty('assertPublishStillAuthorized');
    const work = jest.fn().mockResolvedValue({ success: true });
    await admitted.run(async () => {
      expect(await admitted.context.assertPublishStillAuthorized()).toBeNull();
      return work();
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(lastAudit()).toMatchObject({ outcome: 'published', usedThisHour: 1 });
  });
});

describe('uncertain publish outcomes', () => {
  it.each(['not json', 'null', '[]', '"success"'])('keeps malformed or unconfirmed MCP text %p counted and blocks repeats', async (text) => {
    const result = { content: [{ type: 'text', text }] };
    expect(await admit().run(async () => result)).toBe(result);
    expect(lastAudit()).toMatchObject({ outcome: 'unconfirmed', usedThisHour: 1 });
    now += OUTSIDE_PUBLISH_COOLDOWN_MS - 1;
    expect(() => admit()).toThrow('identical publish');
    now += 1;
    expect(() => admit()).not.toThrow();
  });

  it.each([401, 403, 422])('a definitive HTTP %i write refusal preserves the error and frees its reservation', async (status) => {
    const admitted = admit();
    const error = new Error(`API error (${status}): refused`);
    await expect(admitted.run(async () => {
      await admitted.context.assertPublishStillAuthorized();
      throw error;
    })).rejects.toBe(error);
    expect(lastAudit()).toMatchObject({ outcome: 'not_published', usedThisHour: 0 });
    expect(() => admit()).not.toThrow();
  });

  it('propagates the original timeout before writing while keeping the uncertain attempt counted', async () => {
    const timeout = new SelfCallTimeoutError('wait ended');
    expect(timeout).toBeInstanceOf(Error);
    expect(timeout.message).toBe('wait ended');
    expect(timeout.stack).toContain('wait ended');
    await expect(admit().run(async () => { throw timeout; })).rejects.toBe(timeout);
    expect(lastAudit()).toMatchObject({ outcome: 'unconfirmed', usedThisHour: 1 });
    expect(() => admit()).toThrow('identical publish');
  });
});

describe('self-call timeout classification and wire response', () => {
  class SpecializedTimeout extends SelfCallTimeoutError {}

  it.each([SelfCallTimeoutError, SpecializedTimeout])('serializes %p as uncertain work with the original session', async (Timeout) => {
    mockFetch.mockRejectedValue(new Timeout('internal route details'));
    const body = { sessionId: 'session-7', message: 'do the work' };
    const result = await sendEmmaTurn(CONTEXT, body);
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      content: EMMA_STILL_WORKING_MESSAGE, stillBuilding: true,
      waitTimedOut: true, sessionId: 'session-7',
    });
    expect(JSON.stringify(result)).not.toContain('internal route details');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith({ method: 'POST', path: '/api/agent-mode/generate', context: CONTEXT, body });
  });

  it.each([
    new Error('MCP self-call timed out'),
    Object.assign(new Error('wait ended'), { name: 'SelfCallTimeoutError' }),
    { name: 'SelfCallTimeoutError', message: 'wait ended' },
    null,
  ])('does not classify message/name-only lookalikes %p as a timed-out wait', async (error) => {
    mockFetch.mockRejectedValue(error);
    await expect(sendEmmaTurn(CONTEXT, { sessionId: 'session-7' })).rejects.toBe(error);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
