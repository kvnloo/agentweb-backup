/**
 * ENG-3433 (ENG-2912.bf) — contract tests for the MCP registration of the StackAdapt reporting tool
 * (mcp/server/stackadaptReportingTool.ts).
 *
 * The report actions are covered in services/stackadapt/__tests__/stackadaptReporting.test.ts and the org rules in
 * stackadaptConnection.orgIsolation.test.ts. This file pins what the MCP handler itself answers:
 *   - it is registered once, read-only, for signed-in accounts, under the shared definition;
 *   - a good report comes back as one JSON text block with normalized metrics;
 *   - no connection, a rejected token, a rate limit, a StackAdapt outage and an unexpected failure all come back as
 *     `{ success: false, error_type, error }` and never as a throw, and never carry the token;
 *   - a bad action, date, range or id is refused before anything is sent to StackAdapt;
 *   - the token is looked up for the signed-in caller only, whatever the arguments say.
 * Offline: the connection lookup is mocked and `fetch` is a spy; nothing reaches StackAdapt or DynamoDB.
 */
const mockRegister = jest.fn();
jest.mock('../registry', () => ({ mcpToolRegistry: { register: (...a: unknown[]) => mockRegister(...a) } }));

const mockResolve = jest.fn();
jest.mock('../../../services/stackadapt/stackadaptConnection', () => ({
  resolveStackAdapt: (...a: unknown[]) => mockResolve(...a),
}));

import '../stackadaptReportingTool';
import { STACKADAPT_TOOL_DEFINITION, STACKADAPT_TOOL_NAME } from '../../../services/stackadapt/stackadaptTool';
import { STACKADAPT_GRAPHQL_URL } from '../../../services/stackadapt/stackadaptGraphqlClient';

const TOKEN = 'sa_live_supersecret_token_3433';
const registration = mockRegister.mock.calls[0][0] as {
  name: string;
  readOnly: boolean;
  requiresUserAccount: boolean;
  definition: unknown;
  execute: (args: unknown, context?: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
};
const registrations = mockRegister.mock.calls.length;

let fetchSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

const response = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  json: async () => {
    if (body === undefined) throw new Error('not json');
    return body;
  },
});

/** Runs the registered handler and returns the parsed JSON it answered with, plus the raw text. */
async function call(args: unknown, context: unknown = { userId: 'user-1' }) {
  const out = await registration.execute(args, context);
  expect(out.content).toHaveLength(1);
  expect(out.content[0].type).toBe('text');
  return { body: JSON.parse(out.content[0].text) as Record<string, unknown> & { rows?: unknown; totals?: unknown; error: string }, text: out.content[0].text };
}

beforeEach(() => {
  mockResolve.mockReset().mockResolvedValue({ ok: true, token: TOKEN, ownerUserId: 'user-1', accountId: 'stackadapt-user-1' });
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => {
    throw new Error('unexpected network call');
  });
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('registration', () => {
  it('registers one read-only tool for signed-in accounts under the shared definition', () => {
    expect(registrations).toBe(1);
    expect(registration.name).toBe(STACKADAPT_TOOL_NAME);
    expect(registration.name).toBe('call_stackadapt_reporting_api');
    expect(registration.readOnly).toBe(true);
    expect(registration.requiresUserAccount).toBe(true);
    expect(registration.definition).toBe(STACKADAPT_TOOL_DEFINITION);
  });

  it('the input schema takes no user, org or token argument', () => {
    const props = Object.keys(STACKADAPT_TOOL_DEFINITION.inputSchema.properties);
    expect(props.sort()).toEqual(['action', 'advertiser_id', 'after', 'campaign_ids', 'end_date', 'first', 'start_date']);
    expect(STACKADAPT_TOOL_DEFINITION.inputSchema.additionalProperties).toBe(false);
    expect(STACKADAPT_TOOL_DEFINITION.inputSchema.required).toEqual(['action']);
  });
});

describe('a valid report', () => {
  it('campaign_stats answers one JSON text block with normalized metrics and totals', async () => {
    fetchSpy.mockResolvedValue(response(200, {
      data: {
        campaignDelivery: {
          records: {
            nodes: [
              { campaign: { id: 11, name: 'Spring' }, metrics: { cost: '120.456', impressions: 10000, clicks: 250, conversions: 5 } },
              { campaign: { id: 12, name: 'Idle' }, metrics: { cost: 0, impressions: 0, clicks: 0, conversions: 0 } },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    }));

    const { body, text } = await call({ action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-30', advertiser_id: 'adv_1', campaign_ids: ['11', 12] });

    expect(body.success).toBe(true);
    expect(body.action).toBe('campaign_stats');
    expect(body.date_range).toEqual({ start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(body.rows).toEqual([
      { id: '11', name: 'Spring', spend: 120.46, impressions: 10000, clicks: 250, ctr: 0.025, conversions: 5, cpa: 24.09 },
      // Nothing delivered: ratios are null, never NaN or Infinity.
      { id: '12', name: 'Idle', spend: 0, impressions: 0, clicks: 0, ctr: null, conversions: 0, cpa: null },
    ]);
    expect(body.totals).toEqual({ spend: 120.46, impressions: 10000, clicks: 250, ctr: 0.025, conversions: 5, cpa: 24.09 });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/NaN|Infinity/);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(STACKADAPT_GRAPHQL_URL);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const sent = JSON.parse(init.body);
    expect(sent.query.trim().startsWith('query')).toBe(true);
    expect(sent.variables).toMatchObject({ from: '2026-11-01', to: '2026-11-30', advertiserIds: ['adv_1'], campaignIds: ['11', '12'] });
  });

  it('list_advertisers answers the list and a next cursor', async () => {
    fetchSpy.mockResolvedValue(response(200, {
      data: { advertisers: { nodes: [{ id: 7, name: 'Acme' }], pageInfo: { hasNextPage: true, endCursor: 'c2' } } },
    }));
    const { body } = await call({ action: 'list_advertisers' });
    expect(body).toEqual({ success: true, action: 'list_advertisers', advertisers: [{ id: '7', name: 'Acme' }], next_cursor: 'c2' });
  });
});

describe('the token is looked up for the signed-in caller only', () => {
  it.each([
    [{ userId: 'user-1', agentUserId: 'agent-9' }, 'user-1'],
    [{ agentUserId: 'agent-9' }, 'agent-9'],
    [{}, ''],
    [undefined, ''],
    [{ userId: 42 }, ''],
  ])('context %j resolves for %j', async (context, expected) => {
    mockResolve.mockResolvedValue({ ok: false, reason: 'not_connected', message: 'not connected' });
    await registration.execute({ action: 'list_advertisers' }, context);
    expect(mockResolve).toHaveBeenCalledTimes(1);
    expect(mockResolve).toHaveBeenCalledWith(expected);
  });

  it('a user, org or token named in the arguments is never used', async () => {
    fetchSpy.mockResolvedValue(response(200, { data: { advertisers: { nodes: [], pageInfo: {} } } }));
    await call({ action: 'list_advertisers', userId: 'victim', user_id: 'victim', org_id: 'other-org', token: 'sa_other_token' }, { userId: 'user-1' });
    expect(mockResolve).toHaveBeenCalledWith('user-1');
    expect(fetchSpy.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(String(fetchSpy.mock.calls[0][1].body)).not.toContain('victim');
  });
});

describe('missing credentials: a structured answer, nothing sent', () => {
  it.each([
    ['not_connected', 'StackAdapt is not connected for this organization.'],
    ['ambiguous', 'Several teammates connected StackAdapt tokens.'],
    ['key_unreadable', 'The saved StackAdapt token could not be read.'],
  ])('%s', async (reason, message) => {
    mockResolve.mockResolvedValue({ ok: false, reason, message });
    const { body } = await call({ action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(body).toEqual({ success: false, error_type: reason, error: message });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('upstream failures: a structured answer, never a throw, never the token', () => {
  const args = { action: 'list_advertisers' };

  it.each([401, 403])('HTTP %i reads as a rejected token', async (status) => {
    fetchSpy.mockResolvedValue(response(status, { message: `bad token ${TOKEN}` }));
    const { body, text } = await call(args);
    expect(body).toEqual({
      success: false,
      error_type: 'unauthorized',
      error: 'StackAdapt rejected the saved API token (revoked or expired). Reconnect StackAdapt in Settings.',
    });
    expect(text).not.toContain(TOKEN);
  });

  it('HTTP 429 with Retry-After names the wait', async () => {
    fetchSpy.mockResolvedValue(response(429, {}, { 'retry-after': '17' }));
    const { body } = await call(args);
    expect(body).toEqual({
      success: false,
      error_type: 'rate_limited',
      error: 'StackAdapt is rate-limiting requests. Try again in 17 seconds.',
      retry_after_seconds: 17,
    });
  });

  it('HTTP 429 without Retry-After gives no invented wait', async () => {
    fetchSpy.mockResolvedValue(response(429, {}));
    const { body } = await call(args);
    expect(body).toEqual({ success: false, error_type: 'rate_limited', error: 'StackAdapt is rate-limiting requests. Try again in a minute.' });
    expect(body).not.toHaveProperty('retry_after_seconds');
  });

  it('HTTP 500 is an api_error', async () => {
    fetchSpy.mockResolvedValue(response(500, { nothing: true }));
    const { body } = await call(args);
    expect(body).toEqual({ success: false, error_type: 'api_error', error: 'StackAdapt answered 500.' });
  });

  it('a body that is not JSON is an api_error', async () => {
    fetchSpy.mockResolvedValue(response(502, undefined));
    const { body } = await call(args);
    expect(body).toMatchObject({ success: false, error_type: 'api_error' });
  });

  it('HTTP 200 without data is an api_error, not an empty success', async () => {
    fetchSpy.mockResolvedValue(response(200, {}));
    const { body } = await call(args);
    expect(body).toEqual({ success: false, error_type: 'api_error', error: 'StackAdapt answered without data.' });
  });

  it('a network failure that echoes the token comes back with the token removed', async () => {
    fetchSpy.mockRejectedValue(new Error(`connect ECONNRESET while sending Authorization: Bearer ${TOKEN}`));
    const { body, text } = await call(args);
    expect(body.success).toBe(false);
    expect(body.error_type).toBe('api_error');
    expect(body.error).toContain('Could not reach StackAdapt');
    expect(text).not.toContain(TOKEN);
  });

  it('a GraphQL error that echoes the token comes back with the token removed', async () => {
    fetchSpy.mockResolvedValue(response(200, { errors: [{ message: `token ${TOKEN} lacks access to advertiser 7` }] }));
    const { body, text } = await call(args);
    expect(body).toEqual({ success: false, error_type: 'api_error', error: 'StackAdapt returned an error: token [redacted] lacks access to advertiser 7' });
    expect(text).not.toContain(TOKEN);
  });

  it('an unexpected failure answers a plain message and logs without the token', async () => {
    const hostile = new Proxy({}, {
      get() {
        throw new TypeError(`internal detail with ${TOKEN} at /srv/app/secret.ts:1`);
      },
    });
    const { body, text } = await call(hostile);
    expect(body).toEqual({ success: false, error_type: 'api_error', error: 'The StackAdapt report could not be read. Try again shortly.' });
    expect(text).not.toContain('secret.ts');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TOKEN);
  });
});

describe('invalid input is refused before anything is sent to StackAdapt', () => {
  const range = { start_date: '2026-11-01', end_date: '2026-11-30' };
  it.each([
    ['no arguments at all', undefined, 'action must be one of'],
    ['null arguments', null, 'action must be one of'],
    ['an unknown action', { action: 'delete_campaign' }, 'action must be one of'],
    ['a write-shaped action', { action: 'mutation { deleteCampaign }' }, 'action must be one of'],
    ['a non-string action', { action: ['campaign_stats'] }, 'action must be one of'],
    ['a missing start_date', { action: 'campaign_stats', end_date: '2026-11-30' }, 'start_date is required as YYYY-MM-DD.'],
    ['a missing end_date', { action: 'campaign_stats', start_date: '2026-11-01' }, 'end_date is required as YYYY-MM-DD.'],
    ['a date in another format', { action: 'line_item_stats', start_date: '11/01/2026', end_date: '2026-11-30' }, 'start_date is required as YYYY-MM-DD.'],
    ['a date with a time', { action: 'creative_stats', start_date: '2026-11-01', end_date: '2026-11-30T00:00:00Z' }, 'end_date is required as YYYY-MM-DD.'],
    ['a month that does not exist', { action: 'campaign_stats', start_date: '2026-13-01', end_date: '2026-11-30' }, 'start_date is required as YYYY-MM-DD.'],
    ['a numeric date', { action: 'campaign_stats', start_date: 20261101, end_date: '2026-11-30' }, 'start_date is required as YYYY-MM-DD.'],
    ['a range that runs backwards', { action: 'campaign_stats', start_date: '2026-11-30', end_date: '2026-11-01' }, 'start_date must be on or before end_date.'],
    ['a range over the limit', { action: 'campaign_stats', start_date: '2025-01-01', end_date: '2026-11-30' }, 'The date range can be at most 366 days.'],
    ['an empty campaign_ids list', { action: 'campaign_stats', ...range, campaign_ids: [] }, 'campaign_ids must be a non-empty list of ids.'],
    ['campaign_ids that is not a list', { action: 'campaign_stats', ...range, campaign_ids: '11' }, 'campaign_ids must be a non-empty list of ids.'],
    ['more than 50 campaign_ids', { action: 'campaign_stats', ...range, campaign_ids: Array.from({ length: 51 }, (_, i) => String(i + 1)) }, 'campaign_ids takes at most 50 ids.'],
    ['a campaign id carrying GraphQL', { action: 'campaign_stats', ...range, campaign_ids: ['1") { id } mutation {'] }, 'campaign_ids must be a StackAdapt id.'],
    ['an advertiser id carrying GraphQL', { action: 'list_campaigns', advertiser_id: '1 } mutation { x' }, 'advertiser_id must be a StackAdapt id.'],
    ['an object advertiser id', { action: 'campaign_stats', ...range, advertiser_id: { id: 1 } }, 'advertiser_id must be a StackAdapt id.'],
    ['a page size of zero', { action: 'list_advertisers', first: 0 }, 'first must be a whole number of at least 1.'],
    ['a cursor that is not a string', { action: 'list_advertisers', after: { c: 1 } }, 'after must be the next_cursor from a previous page.'],
  ])('%s', async (_name, args, message) => {
    const { body } = await call(args);
    expect(body.success).toBe(false);
    expect(body.error_type).toBe('refused');
    expect(body.error).toContain(message);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a one-day range and a 366-day range are both accepted', async () => {
    fetchSpy.mockResolvedValue(response(200, { data: { campaignDelivery: { records: { nodes: [], pageInfo: {} } } } }));
    expect((await call({ action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-01' })).body.success).toBe(true);
    expect((await call({ action: 'campaign_stats', start_date: '2025-11-01', end_date: '2026-11-01' })).body.success).toBe(true);
    expect((await call({ action: 'campaign_stats', start_date: '2025-10-31', end_date: '2026-11-01' })).body.error_type).toBe('refused');
  });
});
