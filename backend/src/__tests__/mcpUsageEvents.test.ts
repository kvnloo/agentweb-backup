import type { DynamoAttributeMap } from '../loops/core/ports';
import {
  EMMA_MCP_LOOP_ID,
  buildMcpUsageReport,
  classifyMcpClient,
  recordMcpConnectionAttempt,
  recordMcpFirstToolUse,
  recordMcpToolUse,
  recordMcpOAuthAuthorized,
  recordMcpOAuthStarted,
  recordMcpOAuthTokenIssued,
} from '../services/mcpUsageEventsService';

function fakeStore(seed: DynamoAttributeMap[] = []) {
  const items = new Map<string, DynamoAttributeMap>();
  for (const item of seed) {
    items.set(`${item.loopId}#${item.tsSession}`, item);
  }

  return {
    items,
    put: jest.fn(async (item: DynamoAttributeMap, options?: { condition?: 'attribute_not_exists' }) => {
      const key = `${item.loopId}#${item.tsSession}`;
      if (options?.condition === 'attribute_not_exists' && items.has(key)) {
        const err: any = new Error('conditional failed');
        err.code = 'ConditionalCheckFailedException';
        throw err;
      }
      items.set(key, item);
    }),
    queryByLoopId: jest.fn(async (loopId: string) => [...items.values()].filter((item) => item.loopId === loopId)),
  };
}

describe('mcpUsageEventsService', () => {
  const now = new Date('2026-07-09T20:00:00Z');

  it('records OAuth funnel events without storing secrets', async () => {
    const store = fakeStore();

    await recordMcpOAuthStarted(
      {
        clientId: 'client-1',
        clientName: 'Claude Code',
        redirectUri: 'http://127.0.0.1:49152/callback',
        scope: 'mcp:tools',
        userAgent: 'ClaudeCode/1.0',
        now,
      },
      store,
    );
    await recordMcpOAuthAuthorized(
      {
        userId: 'user-1',
        clientId: 'client-1',
        clientName: 'Claude Code',
        redirectUri: 'http://127.0.0.1:49152/callback',
        scope: 'mcp:tools',
        now: new Date('2026-07-09T20:01:00Z'),
      },
      store,
    );
    await recordMcpOAuthTokenIssued(
      {
        userId: 'user-1',
        clientId: 'client-1',
        clientName: 'Claude Code',
        redirectUri: 'http://127.0.0.1:49152/callback',
        scope: 'mcp:tools',
        now: new Date('2026-07-09T20:02:00Z'),
      },
      store,
    );

    expect(store.put).toHaveBeenCalledTimes(3);
    const rows = [...store.items.values()] as any[];
    expect(rows.map((row) => row.eventType)).toEqual([
      'mcp_oauth_started',
      'mcp_oauth_authorized',
      'mcp_oauth_token_issued',
    ]);
    expect(rows[0].subjectId).toBe('client:client-1');
    expect(rows[1].subjectId).toBe('user-1');
    expect(JSON.stringify(rows)).not.toContain('access-token');
    expect(JSON.stringify(rows)).not.toContain('refresh-token');
  });

  it('records external MCP connection attempts with non-secret auth dimensions', async () => {
    const store = fakeStore();

    await recordMcpConnectionAttempt(
      {
        userId: 'user-1',
        authMethod: 'api_key',
        apiKeyId: 'key-1',
        sessionId: 'session-1',
        userAgent: 'ClaudeCode/1.0',
        requestId: 'req-1',
        now,
      },
      store,
    );

    expect(store.put).toHaveBeenCalledTimes(1);
    const item = [...store.items.values()][0] as any;
    expect(item.loopId).toBe(EMMA_MCP_LOOP_ID);
    expect(item.eventType).toBe('mcp_connection_attempted');
    expect(item.subjectId).toBe('user-1');
    expect(item.dimensions).toEqual({
      product: 'unknown', // ENG-2906: every event names its product; the caller passed none
      authMethod: 'api_key',
      apiKeyId: 'key-1',
      clientType: 'claude_code',
      sessionId: 'session-1',
      userAgent: 'ClaudeCode/1.0',
      requestId: 'req-1',
    });
    expect(JSON.stringify(item)).not.toContain('aw_');
  });

  it('records all successful tool uses while first-use remains once per user', async () => {
    const store = fakeStore();

    await recordMcpToolUse(
      {
        userId: 'user-1',
        toolName: 'install_skills',
        authMethod: 'oauth',
        clientId: 'client-1',
        clientName: 'Claude Code',
        sessionId: 'session-1',
        now,
      },
      store,
    );
    await recordMcpToolUse(
      {
        userId: 'user-1',
        toolName: 'create_gtm_plan',
        authMethod: 'oauth',
        clientId: 'client-1',
        clientName: 'Claude Code',
        sessionId: 'session-1',
        now: new Date('2026-07-09T20:04:00Z'),
      },
      store,
    );
    const first = await recordMcpFirstToolUse(
      {
        userId: 'user-1',
        toolName: 'install_skills',
        authMethod: 'oauth',
        clientId: 'client-1',
        clientName: 'Claude Code',
        sessionId: 'session-1',
        now,
      },
      store,
    );
    const duplicate = await recordMcpFirstToolUse(
      {
        userId: 'user-1',
        toolName: 'create_gtm_plan',
        authMethod: 'oauth',
        clientId: 'client-1',
        clientName: 'Claude Code',
        sessionId: 'session-2',
        now: new Date('2026-07-09T20:05:00Z'),
      },
      store,
    );

    expect(first).toBe(true);
    expect(duplicate).toBe(false);
    expect(store.put).toHaveBeenCalledTimes(4);
    const rows = [...store.items.values()] as any[];
    expect(rows.filter((row) => row.eventType === 'mcp_tool_used')).toHaveLength(2);
    const firstUseRows = rows.filter((row) => row.eventType === 'mcp_first_tool_used');
    expect(firstUseRows).toHaveLength(1);
    expect(firstUseRows[0].tsSession).toBe('first_use#user-1');
    expect(firstUseRows[0].dimensions.toolName).toBe('install_skills');
  });

  it('builds a GTM-readable report with counts and per-user first-use state', async () => {
    const store = fakeStore([
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-09T19:58:00.000Z#client-1#mcp_oauth_started#req-0',
        eventType: 'mcp_oauth_started',
        subjectId: 'client:client-1',
        ts: '2026-07-09T19:58:00.000Z',
        dimensions: { clientId: 'client-1', clientName: 'Claude Code', clientType: 'claude_code' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: 'mcp_oauth_authorized#user-1#client-1',
        eventType: 'mcp_oauth_authorized',
        subjectId: 'user-1',
        ts: '2026-07-09T19:59:00.000Z',
        dimensions: { authMethod: 'oauth', clientId: 'client-1', clientName: 'Claude Code', clientType: 'claude_code' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: 'mcp_oauth_token_issued#user-1#client-1',
        eventType: 'mcp_oauth_token_issued',
        subjectId: 'user-1',
        ts: '2026-07-09T19:59:30.000Z',
        dimensions: { authMethod: 'oauth', clientId: 'client-1', clientName: 'Claude Code', clientType: 'claude_code' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-09T20:00:00.000Z#user-1#mcp_connection_attempted#req-1',
        eventType: 'mcp_connection_attempted',
        subjectId: 'user-1',
        ts: '2026-07-09T20:00:00.000Z',
        dimensions: { authMethod: 'api_key', apiKeyId: 'key-1', userAgent: 'ClaudeCode/1.0' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-09T20:10:00.000Z#user-1#mcp_connection_attempted#req-2',
        eventType: 'mcp_connection_attempted',
        subjectId: 'user-1',
        ts: '2026-07-09T20:10:00.000Z',
        dimensions: { authMethod: 'api_key', apiKeyId: 'key-1', userAgent: 'ClaudeCode/1.0' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-09T20:10:30.000Z#user-1#mcp_tool_used#call-1',
        eventType: 'mcp_tool_used',
        subjectId: 'user-1',
        ts: '2026-07-09T20:10:30.000Z',
        dimensions: { authMethod: 'api_key', toolName: 'install_skills', userAgent: 'ClaudeCode/1.0' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-09T20:12:00.000Z#user-1#mcp_tool_used#call-2',
        eventType: 'mcp_tool_used',
        subjectId: 'user-1',
        ts: '2026-07-09T20:12:00.000Z',
        dimensions: { authMethod: 'api_key', toolName: 'create_gtm_plan', userAgent: 'ClaudeCode/1.0' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: 'first_use#user-1',
        eventType: 'mcp_first_tool_used',
        subjectId: 'user-1',
        ts: '2026-07-09T20:11:00.000Z',
        dimensions: { authMethod: 'api_key', toolName: 'install_skills', userAgent: 'ClaudeCode/1.0' },
      },
      {
        loopId: EMMA_MCP_LOOP_ID,
        tsSession: '2026-07-10T20:00:00.000Z#user-2#mcp_connection_attempted#req-3',
        eventType: 'mcp_connection_attempted',
        subjectId: 'user-2',
        ts: '2026-07-10T20:00:00.000Z',
        dimensions: { authMethod: 'oauth', clientId: 'client-2' },
      },
    ]);

    const report = await buildMcpUsageReport(
      { start: '2026-07-09', end: '2026-07-09' },
      store,
      async (userIds) => new Map(userIds.map((userId) => [userId, { email: `${userId}@example.com`, companyName: 'Acme' }])),
    );

    expect(report.summary).toEqual({
      oauthStarts: 1,
      authorizedUsers: 1,
      tokenIssuedUsers: 1,
      connectionAttempts: 2,
      connectedUsers: 1,
      toolCalls: 2,
      firstUseUsers: 1,
      firstUseRate: 1,
    });
    expect(report.clients).toEqual([
      {
        clientType: 'claude_code',
        oauthStarts: 1,
        authorizedUsers: 1,
        tokenIssuedUsers: 1,
        connectionAttempts: 2,
        connectedUsers: 1,
        toolCalls: 2,
        firstUseUsers: 1,
        clientNames: ['Claude Code'],
      },
    ]);
    expect(report.users).toEqual([
      {
        userId: 'user-1',
        email: 'user-1@example.com',
        companyName: 'Acme',
        oauthAuthorizedAt: '2026-07-09T19:59:00.000Z',
        tokenIssuedAt: '2026-07-09T19:59:30.000Z',
        connectionAttempts: 2,
        firstConnectedAt: '2026-07-09T20:00:00.000Z',
        lastConnectedAt: '2026-07-09T20:10:00.000Z',
        toolCalls: 2,
        lastUsedAt: '2026-07-09T20:12:00.000Z',
        lastToolName: 'create_gtm_plan',
        firstUsedAt: '2026-07-09T20:11:00.000Z',
        firstToolName: 'install_skills',
        authMethods: ['api_key', 'oauth'],
        apiKeyIds: ['key-1'],
        clientIds: ['client-1'],
        clientNames: ['Claude Code'],
        clientTypes: ['claude_code'],
      },
    ]);
  });

  describe('ENG-3507: Zoma first use in the report', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 6, 9, 20, minute));
    const connect = (store: any, userId: string, product: 'zoma' | 'emma_mcp', minute: number) =>
      recordMcpConnectionAttempt({ userId, product, authMethod: 'oauth', clientName: 'Claude Code', now: at(minute) } as any, store);
    const use = (store: any, userId: string, product: 'zoma' | 'emma_mcp', toolName: string, minute: number, clientName = 'Claude Code') =>
      recordMcpToolUse({ userId, product, authMethod: 'oauth', clientName, toolName, now: at(minute) } as any, store);
    const firstUse = (store: any, userId: string, toolName: string, minute: number) =>
      recordMcpFirstToolUse({ userId, product: 'emma_mcp', authMethod: 'oauth', clientName: 'Claude Code', toolName, now: at(minute) } as any, store);
    const build = (store: any) => buildMcpUsageReport({ start: '2026-07-09', end: '2026-07-09' }, store, async () => new Map());

    it('one Emma and one Zoma user who both called a tool give a rate of 1', async () => {
      const store = fakeStore();
      await connect(store, 'emma', 'emma_mcp', 0);
      await use(store, 'emma', 'emma_mcp', 'create_gtm_plan', 1);
      await firstUse(store, 'emma', 'create_gtm_plan', 1);
      await connect(store, 'zoma', 'zoma', 2);
      await use(store, 'zoma', 'zoma', 'zoma_status', 3);
      await use(store, 'zoma', 'zoma', 'zoma_ads_report', 4);

      const report = await build(store);
      expect(report.summary).toMatchObject({ connectedUsers: 2, firstUseUsers: 2, firstUseRate: 1 });
      expect(report.clients).toEqual([expect.objectContaining({ clientType: 'claude_code', connectedUsers: 2, firstUseUsers: 2 })]);
      expect(report.users.find((u) => u.userId === 'zoma')).toMatchObject({ firstUsedAt: at(3).toISOString(), firstToolName: 'zoma_status' });
    });

    it('a Zoma user who never called a tool is connected only', async () => {
      const store = fakeStore();
      await connect(store, 'zoma', 'zoma', 0);
      expect((await build(store)).summary).toMatchObject({ connectedUsers: 1, firstUseUsers: 0, firstUseRate: 0 });
    });

    it('Zoma use with no recorded Zoma connection cannot push the rate above 1', async () => {
      const store = fakeStore();
      await connect(store, 'emma', 'emma_mcp', 0);
      await firstUse(store, 'emma', 'create_gtm_plan', 1);
      await use(store, 'zoma-before-eng-3504', 'zoma', 'zoma_status', 2);
      expect((await build(store)).summary).toMatchObject({ connectedUsers: 1, firstUseUsers: 1, firstUseRate: 1 });
    });

    it('an Emma user whose first use was before the range still does not count', async () => {
      const store = fakeStore();
      await connect(store, 'emma', 'emma_mcp', 0);
      await use(store, 'emma', 'emma_mcp', 'create_gtm_plan', 1);
      expect((await build(store)).summary).toMatchObject({ connectedUsers: 1, toolCalls: 1, firstUseUsers: 0 });
    });

    it('a user of both products counts once, keeps the earliest use, and Emma keeps its client count', async () => {
      const store = fakeStore();
      await connect(store, 'both', 'zoma', 0);
      await use(store, 'both', 'zoma', 'zoma_status', 1, 'OpenAI Codex');
      await connect(store, 'both', 'emma_mcp', 2);
      await firstUse(store, 'both', 'create_gtm_plan', 3);

      const report = await build(store);
      expect(report.summary).toMatchObject({ connectedUsers: 1, firstUseUsers: 1, firstUseRate: 1 });
      expect(report.users[0]).toMatchObject({ firstUsedAt: at(1).toISOString(), firstToolName: 'zoma_status' });
      expect(Object.fromEntries(report.clients.map((c) => [c.clientType, c.firstUseUsers]))).toEqual({ claude_code: 1, codex: 1 });
    });

    it('ENG-3510: a first use by someone who connected before the range is not in the rate', async () => {
      const store = fakeStore();
      await connect(store, 'connected-the-day-before', 'emma_mcp', -24 * 60);
      await firstUse(store, 'connected-the-day-before', 'install_skills', 1);
      await connect(store, 'connected-and-used', 'zoma', 2);
      await use(store, 'connected-and-used', 'zoma', 'zoma_status', 3);
      await connect(store, 'connected-only', 'zoma', 4);

      expect((await build(store)).summary).toMatchObject({ connectedUsers: 2, firstUseUsers: 2, firstUseRate: 0.5 });
    });
  });

  it('returns an empty report when there are no events in the requested range', async () => {
    const store = fakeStore();

    const report = await buildMcpUsageReport({ start: '2026-07-09', end: '2026-07-09' }, store);

    expect(report.summary).toEqual({
      oauthStarts: 0,
      authorizedUsers: 0,
      tokenIssuedUsers: 0,
      connectionAttempts: 0,
      connectedUsers: 0,
      toolCalls: 0,
      firstUseUsers: 0,
      firstUseRate: 0,
    });
    expect(report.clients).toEqual([]);
    expect(report.users).toEqual([]);
  });

  it('classifies major MCP client families from client names and user agents', () => {
    expect(classifyMcpClient({ clientName: 'Claude Code' })).toBe('claude_code');
    expect(classifyMcpClient({ clientName: 'Claude.ai custom connector' })).toBe('claude_ai');
    expect(classifyMcpClient({ userAgent: 'OpenAI-Codex/1.0' })).toBe('codex');
    expect(classifyMcpClient({ clientName: 'ChatGPT custom app' })).toBe('chatgpt');
    expect(classifyMcpClient({ clientName: 'Hermes MCP' })).toBe('hermes');
    expect(classifyMcpClient({ clientName: 'OpenClaw' })).toBe('openclaw');
    expect(classifyMcpClient({ authMethod: 'api_key' })).toBe('api_key');
    // ENG-2747: the client Databricks registers through DCR (seen live 2026-11-12).
    expect(classifyMcpClient({ clientName: 'Databricks' })).toBe('databricks');
    expect(classifyMcpClient({ redirectUri: 'https://oregon.cloud.databricks.com/api/2.0/http/oauth/redirect' })).toBe('databricks');
    expect(classifyMcpClient({ clientName: 'Databricks', userAgent: 'claude-agent' })).toBe('databricks');
    expect(classifyMcpClient({ redirectUri: 'https://adb-1.2.azuredatabricks.net/api/2.0/http/oauth/redirect' })).toBe('databricks');
    // Same host test as the Zoma read-only gate: lookalike hosts and a bare user agent do not count.
    expect(classifyMcpClient({ redirectUri: 'https://databricks.com.evil.example/cb' })).toBe('unknown');
    expect(classifyMcpClient({ userAgent: 'databricks-sdk-py/0.40' })).toBe('unknown');
    // aw_ key callers stay in the api_key bucket.
    expect(classifyMcpClient({ authMethod: 'api_key', userAgent: 'databricks-sdk-py/0.40' })).toBe('api_key');
    expect(classifyMcpClient({ authMethod: 'api_key', clientName: 'Databricks' })).toBe('api_key');
  });
});

describe('refused calls', () => {
  it('store at most a fixed number of rows for an account in a day', async () => {
    const { recordMcpToolRefused, REFUSED_ROWS_PER_ACCOUNT_PER_DAY } = jest.requireActual('../services/mcpUsageEventsService');
    const store = { put: jest.fn().mockResolvedValue(undefined), queryByLoopId: jest.fn() };
    const call = (userId: string, day: string) => recordMcpToolRefused({ userId, toolName: 'meta_ads_read', product: 'zoma', errorCode: 'refused', now: new Date(`${day}T10:00:00Z`) }, store);
    for (let i = 0; i < REFUSED_ROWS_PER_ACCOUNT_PER_DAY + 20; i++) await call('u-loop', '2026-01-01');
    expect(store.put).toHaveBeenCalledTimes(REFUSED_ROWS_PER_ACCOUNT_PER_DAY);
    expect(store.put.mock.calls[0][0].eventType).toBe('mcp_tool_refused');
    await expect(call('u-other', '2026-01-01')).resolves.toBe(true);
    await expect(call('u-loop', '2026-01-02')).resolves.toBe(true);
  });
});
