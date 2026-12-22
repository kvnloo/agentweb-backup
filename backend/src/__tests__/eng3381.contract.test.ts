import { resolveClientScopedContext } from '../mcp/server/adminClientScope';
import { CLIENT_ID_SCHEMA_PROPERTY, ctx, pageBuildCtx, jsonResult } from '../mcp/server/toolHelpers';
import { sessionForExternalAgent as project } from '../mcp/server/sessionForAgent';
import { PUBLIC_NODE_BUDGET } from '../mcp/server/publicResponseSanitizer';

test('malformed client_id never silently runs as the caller', async () => {
  const caller = { userId: 'caller', sessionId: 'one' };
  for (const id of [undefined, null]) {
    await expect(resolveClientScopedContext(caller, id, 'list_tasks')).resolves.toMatchObject(caller);
  }
  for (const id of ['   ', false, 0, { userId: 'other' }]) {
    await expect(resolveClientScopedContext(caller, id, 'list_tasks')).rejects.toThrow(/client_id must be a non-blank string/);
  }
});

test('client_id is a string argument, not an authenticated identity override', () => {
  expect(CLIENT_ID_SCHEMA_PROPERTY.type).toBe('string');
  for (const client_id of ['another-client', null, { userId: 'other' }]) {
    const projected = ctx({ userId: 'caller', client_id });
    expect(projected.userId).toBe('caller');
    expect(projected).not.toHaveProperty('client_id');
  }
});

test('delegation stays request-local; only page builds receive externalMcp', () => {
  const request = { userId: 'client', agentUserId: 'agent', sessionId: 'one', isDelegatedAccess: true, externalMcp: true, secret: 'private' };
  expect(ctx(request)).toEqual({ userId: 'client', agentUserId: 'agent', sessionId: 'one', isDelegatedAccess: true });
  expect(pageBuildCtx(request)).toEqual({ ...ctx(request), externalMcp: true });
  expect(ctx(null).sessionId).toBeUndefined();
  expect(ctx('bad').userId).toBeUndefined();
});

test('plain errors stay readable and structured errors preserve falsy fields', () => {
  expect(jsonResult('invalid').content).toEqual([{ type: 'text', text: 'invalid' }]);
  const error = { error: 'missing', retry: false, count: 0 };
  expect(JSON.parse(jsonResult(error).content[0].text)).toEqual(error);
});

test('oversized details do not displace the newest answer or leak into another session', () => {
  const latest = { role: 'assistant', content: 'done', details: Array(PUBLIC_NODE_BUDGET + 1).fill(1) };
  const view = project({ messages: [latest], isGenerating: false });
  expect(view.messages).toEqual([{ role: 'assistant', content: 'done', detailsOmitted: true }]);
  expect(view.isGenerating).toBe(false);
  expect(latest.details).toBeDefined();
  expect(project({ messages: 'bad' })).toEqual({});
  expect(project({})).toEqual({});
});
