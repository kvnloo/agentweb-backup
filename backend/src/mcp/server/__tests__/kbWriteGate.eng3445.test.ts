/**
 * ENG-3445: unit contract for kbWriteGate.ts with injected KbWriteGateDeps. No module is mocked and nothing is read from DynamoDB or the
 * network: the gate's two reads (the stored key, the user's org) are the injected functions below.
 *
 * kbScopedKeys.eng3250.test.ts covers the same gate through the registered tools; this file calls the gate's own exports directly.
 */
import {
  KB_WRITE_REQUEST_REF_MAX_CHARS,
  KB_WRITE_TOOL_SCOPE,
  auditKbWriteBoundaryRefusal,
  isKbWriteTool,
  requestRefError,
  runGatedKbWrite,
  type KbWriteGateDeps,
  type KbWriteTool,
  type StoredKeyForKbWrite,
} from '../kbWriteGate';

const KB_WRITE_TOOLS: KbWriteTool[] = ['create_knowledge_base_file', 'update_knowledge_base_file_content', 'delete_knowledge_base_file'];

let infoSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

beforeEach(() => {
  infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  infoSpy.mockRestore();
  errorSpy.mockRestore();
});

/** Every `mcp_kb_write` line written to console.info, parsed. */
function auditLines(): Array<Record<string, unknown>> {
  return infoSpy.mock.calls
    .map((call) => {
      try {
        return JSON.parse(String(call[0]));
      } catch {
        return undefined;
      }
    })
    .filter((line): line is Record<string, unknown> => line?.event === 'mcp_kb_write');
}

function answerOf(result: any): any {
  return JSON.parse(result.content[0].text);
}

describe('isKbWriteTool (AC1)', () => {
  it.each(KB_WRITE_TOOLS)('%s is a knowledge-base write tool', (tool) => {
    expect(isKbWriteTool(tool)).toBe(true);
  });

  it('the scope map names exactly the three write tools', () => {
    expect(Object.keys(KB_WRITE_TOOL_SCOPE).sort()).toEqual([...KB_WRITE_TOOLS].sort());
  });

  it.each([
    'list_knowledge_bases',
    'list_knowledge_base_files',
    'read_knowledge_base_file',
    'create_knowledge_base',
    'emma_send_message',
    'CREATE_KNOWLEDGE_BASE_FILE',
    ' create_knowledge_base_file',
    'create_knowledge_base_file ',
    '',
    // Inherited Object.prototype names must not read as tools.
    'toString',
    'constructor',
    'hasOwnProperty',
    '__proto__',
  ])('%p is not', (tool) => {
    expect(isKbWriteTool(tool)).toBe(false);
  });
});

describe('auditKbWriteBoundaryRefusal (AC2)', () => {
  it.each(KB_WRITE_TOOLS)('%s: one refused/scope_boundary line', (tool) => {
    auditKbWriteBoundaryRefusal(tool, 'key-1', 'user-1');
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(infoSpy.mock.calls[0][0])).toEqual({
      event: 'mcp_kb_write',
      tool,
      authMethod: 'api_key',
      keyId: 'key-1',
      userId: 'user-1',
      outcome: 'refused',
      reason: 'scope_boundary',
    });
  });

  it('leaves keyId and userId out of the line when they are not known', () => {
    auditKbWriteBoundaryRefusal('delete_knowledge_base_file', undefined, undefined);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(infoSpy.mock.calls[0][0])).toEqual({
      event: 'mcp_kb_write',
      tool: 'delete_knowledge_base_file',
      authMethod: 'api_key',
      outcome: 'refused',
      reason: 'scope_boundary',
    });
  });

  it.each(['list_knowledge_bases', 'emma_send_message', 'toString', ''])('%p: nothing is logged', (tool) => {
    auditKbWriteBoundaryRefusal(tool, 'key-1', 'user-1');
    expect(infoSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('requestRefError (AC3)', () => {
  it('the limit is 500 characters', () => {
    expect(KB_WRITE_REQUEST_REF_MAX_CHARS).toBe(500);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
    ['spaces', '   '],
    ['tabs and newlines', '\t\n \r\n'],
    ['a number', 42],
    ['an object', { ref: 'TICKET-1' }],
    ['an array', ['TICKET-1']],
    ['true', true],
  ])('%s is refused as missing', (_name, raw) => {
    expect(requestRefError(raw)).toMatch(/^request_ref is required/);
  });

  it('501 characters is refused as too long, and the message gives both lengths', () => {
    const error = requestRefError('x'.repeat(KB_WRITE_REQUEST_REF_MAX_CHARS + 1));
    expect(error).toMatch(/^request_ref is too long/);
    expect(error).toContain('501');
    expect(error).toContain('500');
  });

  it.each([
    ['a ticket id', 'TICKET-123'],
    ['a link', 'https://example.slack.com/archives/C1/p1700000000000100'],
    ['one character', 'x'],
    ['padded text', '  TICKET-123  '],
    ['exactly 500 characters', 'x'.repeat(KB_WRITE_REQUEST_REF_MAX_CHARS)],
  ])('%s is accepted', (_name, raw) => {
    expect(requestRefError(raw)).toBeNull();
  });
});

describe('a narrow-scope key is checked against the stored key and the user\'s org (AC4)', () => {
  const ORG = 'org-1';

  function deps(overrides: Partial<KbWriteGateDeps> = {}): jest.Mocked<KbWriteGateDeps> {
    return {
      getUsableKey: jest.fn(async (): Promise<StoredKeyForKbWrite | null> => ({ scopes: ['knowledge:write', 'knowledge:delete'], orgId: ORG })),
      getUserOrgId: jest.fn(async (): Promise<string | undefined> => ORG),
      ...overrides,
    } as jest.Mocked<KbWriteGateDeps>;
  }

  function narrowContext(scopes: unknown = ['knowledge:write', 'knowledge:delete'], extra: Record<string, unknown> = {}) {
    return { externalMcp: true, authMethod: 'api_key', apiKeyId: 'key-1', userId: 'user-1', apiKeyScopes: scopes, ...extra };
  }

  const args = { kb_id: 'kb-1', file_name: 'notes.txt', content: 'hello', request_ref: 'TICKET-123' };
  const written = { content: [{ type: 'text', text: JSON.stringify({ success: true, file_key: 'fk-1', kb_id: 'kb-1' }) }] };

  async function expectRefused(
    tool: KbWriteTool,
    callArgs: any,
    context: any,
    gateDeps: KbWriteGateDeps,
    reason: string,
  ): Promise<void> {
    const work = jest.fn(async () => written);
    const result = await runGatedKbWrite(tool, callArgs, context, work, gateDeps);
    expect(work).not.toHaveBeenCalled();
    const answer = answerOf(result);
    expect(answer).toMatchObject({ success: false, refused: true, reason });
    expect(answer.error).toContain(`${tool} was not run`);
    expect(answer.error).toContain('Nothing was written.');
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'mcp_kb_write', tool, authMethod: 'api_key', outcome: 'refused', reason });
    // The content is never on the audit line or in the answer.
    expect(JSON.stringify(lines[0])).not.toContain('hello');
    expect(JSON.stringify(answer)).not.toContain('hello');
  }

  it.each(KB_WRITE_TOOLS)('%s is allowed when the key is usable, holds the scope and its org is the user\'s org', async (tool) => {
    const gateDeps = deps();
    const work = jest.fn(async () => written);
    const result = await runGatedKbWrite(tool, args, narrowContext(), work, gateDeps);
    expect(result).toBe(written);
    expect(work).toHaveBeenCalledTimes(1);
    expect(gateDeps.getUsableKey).toHaveBeenCalledWith('key-1', 'user-1');
    expect(gateDeps.getUserOrgId).toHaveBeenCalledWith('user-1');
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: 'mcp_kb_write', tool, authMethod: 'api_key', keyId: 'key-1', userId: 'user-1', orgId: ORG, outcome: 'ok', requestRef: 'TICKET-123',
    });
  });

  it('refused when the stored key is null (revoked or expired)', async () => {
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUsableKey: jest.fn(async () => null) }), 'key_inactive');
  });

  it('refused when the stored key cannot be read', async () => {
    const getUsableKey = jest.fn(async () => {
      throw new Error('read failed');
    });
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUsableKey }), 'key_unverified');
  });

  it.each([
    ['undefined', undefined],
    ['an empty string', ''],
    ['not a string', 7],
  ])('refused when the stored key has no orgId (%s)', async (_name, orgId) => {
    const getUsableKey = jest.fn(async () => ({ scopes: ['knowledge:write'], orgId } as StoredKeyForKbWrite));
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUsableKey }), 'org_missing');
  });

  it.each([
    ['another scope only', ['knowledge:delete']],
    ['no scopes', []],
    ['scopes missing', undefined],
    ['scopes as a string, not a list', 'knowledge:write'],
  ])('refused when the stored key no longer holds the scope (%s)', async (_name, scopes) => {
    const getUsableKey = jest.fn(async () => ({ scopes, orgId: ORG } as StoredKeyForKbWrite));
    await expectRefused('update_knowledge_base_file_content', args, narrowContext(), deps({ getUsableKey }), 'scope_withdrawn');
  });

  it('a stored knowledge:write key does not delete, and a stored knowledge:delete key does', async () => {
    const context = narrowContext(['knowledge:delete']);
    const writeOnly = deps({ getUsableKey: jest.fn(async () => ({ scopes: ['knowledge:write'], orgId: ORG })) });
    await expectRefused('delete_knowledge_base_file', args, context, writeOnly, 'scope_withdrawn');

    infoSpy.mockClear();
    const work = jest.fn(async () => written);
    const deleteKey = deps({ getUsableKey: jest.fn(async () => ({ scopes: ['knowledge:delete'], orgId: ORG })) });
    expect(await runGatedKbWrite('delete_knowledge_base_file', args, context, work, deleteKey)).toBe(written);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('refused when the key the session presents does not hold the scope, before the stored key is read', async () => {
    const gateDeps = deps();
    await expectRefused('delete_knowledge_base_file', args, narrowContext(['knowledge:write']), gateDeps, 'scope');
    expect(gateDeps.getUsableKey).not.toHaveBeenCalled();
  });

  it('refused when the user is now in another org', async () => {
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUserOrgId: jest.fn(async () => 'org-2') }), 'org_mismatch');
  });

  it('refused when the user is in no org', async () => {
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUserOrgId: jest.fn(async () => undefined) }), 'org_mismatch');
  });

  it('refused when the user\'s org cannot be read', async () => {
    const getUserOrgId = jest.fn(async () => {
      throw new Error('read failed');
    });
    await expectRefused('create_knowledge_base_file', args, narrowContext(), deps({ getUserOrgId }), 'org_unverified');
  });

  it.each([
    ['missing', undefined],
    ['whitespace', '   '],
    ['too long', 'x'.repeat(KB_WRITE_REQUEST_REF_MAX_CHARS + 1)],
  ])('refused on a %s request_ref, before the stored key is read', async (_name, requestRef) => {
    const gateDeps = deps();
    await expectRefused('create_knowledge_base_file', { ...args, request_ref: requestRef }, narrowContext(), gateDeps, 'request_ref');
    expect(gateDeps.getUsableKey).not.toHaveBeenCalled();
  });

  it.each([
    ['no key id', { apiKeyId: undefined }],
    ['no user id', { userId: undefined }],
  ])('refused when the api_key context has %s', async (_name, extra) => {
    const gateDeps = deps();
    await expectRefused('create_knowledge_base_file', args, narrowContext(undefined, extra), gateDeps, 'not_api_key');
    expect(gateDeps.getUsableKey).not.toHaveBeenCalled();
  });

  it('an api_key context with no resolved scopes is treated as narrow and refused, not waved through', async () => {
    const context = { externalMcp: true, authMethod: 'api_key', apiKeyId: 'key-1', userId: 'user-1' };
    await expectRefused('create_knowledge_base_file', args, context, deps(), 'scope');
  });

  it.each([
    ['a tools:execute key', { externalMcp: true, authMethod: 'api_key', apiKeyId: 'key-1', userId: 'user-1', apiKeyScopes: ['tools:read', 'tools:execute'] }, 'api_key'],
    ['an OAuth client', { externalMcp: true, authMethod: 'oauth', userId: 'user-1' }, 'oauth'],
    ['an in-process caller', { userId: 'user-1' }, 'internal'],
  ])('%s is not gated: no request_ref, no key or org read, one audit line', async (_name, context, authMethod) => {
    const gateDeps = deps();
    const work = jest.fn(async () => written);
    const result = await runGatedKbWrite('create_knowledge_base_file', { kb_id: 'kb-1', file_name: 'notes.txt', content: 'hello' }, context, work, gateDeps);
    expect(result).toBe(written);
    expect(work).toHaveBeenCalledTimes(1);
    expect(gateDeps.getUsableKey).not.toHaveBeenCalled();
    expect(gateDeps.getUserOrgId).not.toHaveBeenCalled();
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'mcp_kb_write', authMethod, outcome: 'ok' });
  });
});
