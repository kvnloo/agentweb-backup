import { sanitizePublicToolResult, shouldSanitizePublicResponse } from '../publicResponseSanitizer';

describe('ENG-3374 public response contract (pure)', () => {
  // Deliberately independent of INTERNAL_ID_KEYS: deleting a production key must fail a test.
  it.each([
    'traceId', 'trace_id', 'spanId', 'span_id', 'langfuseTraceId', 'langfuse_trace_id',
    'xrayTraceId', 'telemetry', 'rawTelemetry', 'raw_telemetry', 'debug', '_debug',
    'cronJobId', 'lambdaRequestId', 'awsRequestId', 'stripeCustomerId', 'stripe_customer_id',
    'stripeSubscriptionId', 'stripe_subscription_id', 'stripePaymentIntentId', 'stripePriceId',
    'stripeCheckoutSessionId', 'apiKeyId', 'oauthClientId', 'agentUserId', 'passwordHash',
    'refreshToken', 'accessToken', 'ipAddress', 'userAgent',
  ])('removes %s from structured and encoded payloads without losing public fields', (key) => {
    const row = Object.freeze({ id: 'campaign-1', name: 'Public campaign', [key]: 'private-value' });
    const input = Object.freeze({
      [key]: 'private-envelope',
      structuredContent: Object.freeze({ rows: Object.freeze([row]) }),
      content: Object.freeze([Object.freeze({ type: 'text', text: JSON.stringify({ rows: [row] }) })]),
    });
    const result = sanitizePublicToolResult(input, 'list_campaigns');
    const expected = { rows: [{ id: 'campaign-1', name: 'Public campaign' }] };
    expect(result).toEqual({ structuredContent: expected, content: [{ type: 'text', text: expect.any(String) }] });
    expect(JSON.parse(result.content[0].text)).toEqual(expected);
    expect(row[key as keyof typeof row]).toBe('private-value');
    expect(input[key as keyof typeof input]).toBe('private-envelope');
  });

  it.each([null, undefined, false, 0, '', 'ordinary text', '{broken', '[1,', '"unterminated'])
  ('preserves null, scalar or malformed JSON input: %p', (input) => {
    expect(sanitizePublicToolResult(input)).toBe(input);
  });

  it('preserves safe mixed payloads, empty containers, resource handles and clean JSON bytes', () => {
    const input = {
      success: false, count: 0, error: null,
      rows: [null, false, 0, '', [], {}, { id: 'resource', campaignId: 'campaign', url: 'https://example.test/item' }],
      content: [null, 42, { type: 'text', text: ' { "name" : "kept" } ' }, { type: 'text', text: '{broken' }],
    };
    expect(sanitizePublicToolResult(input)).toEqual(input);
  });

  it('sanitizes arrays inside multiply encoded JSON and leaves malformed sibling blocks intact', () => {
    const input = { content: [null, { type: 'text', text: '{broken' }, {
      type: 'text', text: JSON.stringify(JSON.stringify([{ accessToken: 'secret', value: 0 }, null, false])),
    }], extra: [[{ passwordHash: 'secret', value: '' }]] };
    const result = sanitizePublicToolResult(input);
    expect(result.content.slice(0, 2)).toEqual(input.content.slice(0, 2));
    expect(JSON.parse(JSON.parse(result.content[2].text))).toEqual([{ value: 0 }, null, false]);
    expect(result.extra).toEqual([[{ value: '' }]]);
  });

  it('cuts active cycles but preserves both occurrences of a shared safe object', () => {
    const shared = Object.freeze({ name: 'safe', accessToken: 'secret' });
    const input: Record<string, unknown> = { first: shared, second: shared };
    input.loop = [input];
    expect(sanitizePublicToolResult(input)).toEqual({ first: { name: 'safe' }, second: { name: 'safe' }, loop: [null] });
    expect(shared.accessToken).toBe('secret');
    expect(input.loop).toEqual([input]);
  });

  it('fails closed on an over-budget tail instead of exposing an unvisited secret', () => {
    const result = sanitizePublicToolResult([...Array(10000).fill(0), { accessToken: 'tail-secret' }]);
    expect(result.slice(0, 9999)).toEqual(Array(9999).fill(0));
    expect(result.slice(9999)).toEqual([null, null]);
  });

  it('keeps follow-up handles only for the relevant tool purpose, never credentials', () => {
    const input = { session_id: 's', run_id: 'r', request_id: 'q', accessToken: 'secret', id: 'public' };
    expect(sanitizePublicToolResult(input, 'list_campaigns')).toEqual({ id: 'public' });
    expect(sanitizePublicToolResult(input, 'emma_create_session')).toEqual({ session_id: 's', id: 'public' });
    expect(sanitizePublicToolResult(input, 'test_scheduled_chat')).toEqual({ run_id: 'r', id: 'public' });
    expect(sanitizePublicToolResult(input, 'emma_get_session')).toEqual({ session_id: 's', run_id: 'r', request_id: 'q', id: 'public' });
  });

  it.each(['client_id', 'clientId'])('does not trust a non-admin %s argument to bypass stripping', (key) => {
    for (const callerIsAdmin of [undefined, false]) {
      expect(shouldSanitizePublicResponse('list_campaigns', { [key]: 'client' }, { externalMcp: true, callerIsAdmin })).toBe(true);
    }
    expect(shouldSanitizePublicResponse('list_campaigns', { [key]: 'client' }, { externalMcp: true, callerIsAdmin: true })).toBe(false);
    expect(shouldSanitizePublicResponse('list_campaigns', undefined, { externalMcp: true, callerIsAdmin: true })).toBe(true);
  });

  it('preserves the internal, admin-tool and own-content exemptions', () => {
    expect(shouldSanitizePublicResponse('list_campaigns', undefined, {})).toBe(false);
    for (const name of ['get_session_transcript', 'get_user_by_id', 'save_memory', 'list_memories', 'read_file_content', 'read_knowledge_base_files']) {
      expect(shouldSanitizePublicResponse(name, undefined, { externalMcp: true })).toBe(false);
    }
  });
});
