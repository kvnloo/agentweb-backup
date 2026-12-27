import { ToolRegistry } from '../mcp/client/toolRegistry';
import { buildMcpToolTelemetry, redactSensitive } from '../mcp/client/mcpToolTelemetry';

jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn() }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({}));

test('call records omit stale errors and clamp malformed attempts', () => {
  const event = buildMcpToolTelemetry({ serverName: 'fixture', toolName: 'read', transport: 'stdio',
    phase: 'call', attempt: 0, maxAttempts: 3, error: new Error('stale') });
  expect(JSON.parse(JSON.stringify(event))).toEqual({ event: 'mcp_tool_call', serverName: 'fixture',
    toolName: 'read', transport: 'stdio', phase: 'call', retryCount: 0, maxAttempts: 3,
    chatSessionId: 'NO_SESSION_ID', mcpSessionId: 'NO_SESSION_ID' });
});

test('retry records redact credentials before serialization', () => {
  const event = buildMcpToolTelemetry({ serverName: 'fixture', toolName: 'read', transport: 'stdio',
    phase: 'retry', attempt: 2, durationMs: 37, maxAttempts: 3, error: 'password=private', mcpSessionId: '12345678-private' });
  expect(event).toMatchObject({ phase: 'retry', retryCount: 1, durationMs: 37, mcpSessionId: '12345678',
    errorMessage: 'password=[REDACTED]' });
  expect(JSON.stringify(event)).not.toContain('private');
});

test('failure events preserve retries without exposing credentials or full sessions', () => {
  const event = buildMcpToolTelemetry({ serverName: 'fixture', toolName: 'read', transport: 'stdio',
    chatSessionId: 'abcdefgh-private', phase: 'final_failure', attempt: 3, durationMs: 37, maxAttempts: 3,
    error: new Error('timeout Bearer private-token') });
  expect(event).toMatchObject({ event: 'mcp_tool_call', retryCount: 2, durationMs: 37, chatSessionId: 'abcdefgh',
    errorClass: expect.any(String), errorMessage: 'timeout Bearer [REDACTED]' });
  expect(redactSensitive(null)).toBe('');
  expect(redactSensitive(42)).toBe('42');
});

test('replacement by name leaves no older tool after removal', () => {
  const registry = new ToolRegistry();
  const tool = { name: 'fixture', definition: {}, execute: jest.fn() };
  registry.register(tool);
  const replacement = { ...tool, execute: jest.fn() };
  registry.register(replacement);
  expect(registry.getTool(tool.name)).toBe(replacement);
  expect(registry.unregister(tool.name)).toBe(true);
  expect(registry.getTool(tool.name)).toBeUndefined();
});

test('unknown names reject before dispatch', async () => {
  const context = { userId: 'fixture', sessionId: 'session', llmModel: 'mock', service: {} };
  await expect(new ToolRegistry().execute('unknown_fixture', {}, context)).rejects.toThrow('Unknown tool: unknown_fixture');
});
