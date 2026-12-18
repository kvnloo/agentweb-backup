/** ENG-3369: the anonymous demo's real quotas are per-IP and daily global,
 * not per-session. New sessions must never replenish either budget. */
import { AnonymousToolLimiter } from '../mcp/server/anonymousToolLimits';
import { reviewSite } from '../mcp/server/reviewSiteTool';

describe('ENG-3369: anonymous quota boundaries', () => {
  const keys = [
    'MCP_ANONYMOUS_PER_IP_LIMIT',
    'MCP_ANONYMOUS_PER_IP_WINDOW_MS',
    'MCP_ANONYMOUS_GLOBAL_DAILY_LIMIT',
  ];
  let original: Array<string | undefined>;
  let now: number;
  let limiter: AnonymousToolLimiter;

  beforeEach(() => {
    original = keys.map(key => process.env[key]);
    process.env.MCP_ANONYMOUS_PER_IP_LIMIT = '2';
    process.env.MCP_ANONYMOUS_PER_IP_WINDOW_MS = '1000';
    process.env.MCP_ANONYMOUS_GLOBAL_DAILY_LIMIT = '3';
    now = Date.parse('2026-12-11T12:00:00Z');
    limiter = new AnonymousToolLimiter(() => now);
  });

  afterEach(() => {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
  });

  it('expires each hit at the exact rolling-window boundary, not on a fixed window', () => {
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
    now += 100;
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
    now += 899;
    expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'ip' });
    now += 1;
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
  });

  it('does not charge refused IP attempts against the shared daily budget', () => {
    limiter.check('ip-a');
    limiter.check('ip-a');
    for (let n = 0; n < 5; n++) {
      expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'ip' });
    }
    expect(limiter.check('ip-b')).toEqual({ allowed: true });
    expect(limiter.check('ip-c')).toMatchObject({ allowed: false, scope: 'global' });
  });

  it('does not replenish the daily budget when the IP window expires', () => {
    limiter.check('ip-a');
    limiter.check('ip-b');
    limiter.check('ip-c');
    now += 1000;
    expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'global' });
  });

  it('resets the global budget at UTC midnight while retaining recent IP hits', () => {
    now = Date.parse('2026-12-11T23:59:59.500Z');
    limiter.check('ip-a');
    limiter.check('ip-a');
    limiter.check('ip-b');
    expect(limiter.check('ip-c')).toMatchObject({ allowed: false, scope: 'global' });
    now += 500;
    expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'ip' });
    expect(limiter.check('ip-c')).toEqual({ allowed: true });
  });

  it.each(['0', '-1', 'not-a-number', 'Infinity', undefined])(
    'uses bounded defaults for invalid environment limits (%s)', value => {
      keys.forEach(key => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      for (let n = 0; n < 5; n++) expect(limiter.check('ip-a').allowed).toBe(true);
      expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'ip' });
      for (let n = 0; n < 195; n++) expect(limiter.check(`ip-${n}`).allowed).toBe(true);
      expect(limiter.check('ip-new')).toMatchObject({ allowed: false, scope: 'global' });
    },
  );

  it('keeps the default rolling window closed until precisely one hour', () => {
    delete process.env.MCP_ANONYMOUS_PER_IP_WINDOW_MS;
    limiter.check('ip-a');
    limiter.check('ip-a');
    now += 3_600_000 - 1;
    expect(limiter.check('ip-a')).toMatchObject({ allowed: false, scope: 'ip' });
    now += 1;
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
  });

  it.each(['ip', 'global'] as const)('serializes a %s refusal without DNS or HTTP work', async scope => {
    process.env.MCP_ANONYMOUS_PER_IP_LIMIT = '1';
    process.env.MCP_ANONYMOUS_GLOBAL_DAILY_LIMIT = scope === 'ip' ? '3' : '1';
    limiter.check('ip-a');
    const request = jest.fn();
    const resolvePinned = jest.fn();
    const result = await reviewSite({ url: 'https://example.com' }, 'ip-a', {
      limiter, fetchDeps: { request, resolvePinned },
    });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      status: 'rate_limited', scope, error: expect.stringMatching(/Connect.*account/),
    });
    expect(request).not.toHaveBeenCalled();
    expect(resolvePinned).not.toHaveBeenCalled();
  });

  it('reset clears both limits without affecting another limiter instance', () => {
    const other = new AnonymousToolLimiter(() => now);
    for (const instance of [limiter, other]) {
      instance.check('ip-a');
      instance.check('ip-a');
      instance.check('ip-b');
    }
    limiter.reset();
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
    expect(limiter.check('ip-a')).toEqual({ allowed: true });
    expect(limiter.check('ip-b')).toEqual({ allowed: true });
    expect(other.check('ip-new')).toMatchObject({ allowed: false, scope: 'global' });
  });
});
