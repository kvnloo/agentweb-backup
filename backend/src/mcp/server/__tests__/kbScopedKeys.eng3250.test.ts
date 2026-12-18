/**
 * ENG-3250: scoped knowledge-base writes for outside agents.
 *
 * Pins: purely additive. tools:execute (and legacy no-scope) keys, OAuth clients and in-process callers call the three KB write tools as
 * before, request_ref optional. knowledge:write (create, update) / knowledge:delete (delete) let a key without tools:execute call the
 * matching tools; such a narrow key must name a request_ref and its stored key is re-read (revoked/expired/withdrawn scope refused, an org
 * key whose user left the org, or with no org at all, refused). No caller writes another account's (or org's) KB; every call, by anyone,
 * writes one audit line without the content; a knowledge key cannot call any agent-run tool; and a write lands where Emma reads that org's
 * knowledge.
 */
const mockMcpFetch = jest.fn();
jest.mock('../httpClient', () => ({
  mcpFetch: (...args: any[]) => mockMcpFetch(...args),
  generateSelfCallToken: jest.fn().mockReturnValue('mock-jwt'),
  clearUserCache: jest.fn(),
}));
jest.mock('../../../services/evaluationPolicy', () => ({
  enforceEvaluationTool: jest.fn().mockResolvedValue(undefined),
  isEvaluationUser: () => false,
  requireActiveEvaluation: jest.fn(),
}));
jest.mock('../../../services/funding/runFunding', () => ({
  currentRunFunding: () => ({ source: 'test' }),
  resolveRunFunding: jest.fn(),
  withRunFunding: (_f: any, fn: () => any) => fn(),
}));
const mockGetUsableKey = jest.fn();
const mockGetUserByIdConsistent = jest.fn();
jest.mock('../../../services/agentApiKeyService', () => ({
  agentApiKeyService: { getUsableKey: (...args: any[]) => mockGetUsableKey(...args) },
}));

// One task store behind the KB write routes (mcpFetch) AND the db reads Emma's knowledge listing uses.
const store: { tasks: Record<string, any>; users: Record<string, any>; orgs: Record<string, any> } = { tasks: {}, users: {}, orgs: {} };
jest.mock('../../../services/db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => store.users[id] ?? null),
    // kbWriteGate reads the org consistently.
    getUserByIdConsistent: (...args: any[]) => mockGetUserByIdConsistent(...args),
  },
  orgDb: {
    getOrgById: jest.fn(async (id: string) => store.orgs[id] ?? null),
    getOrgMembers: jest.fn(async (orgId: string) => Object.values(store.users).filter((u: any) => u.orgId === orgId)),
  },
  taskDb: {
    getTasksWithKnowledgeBase: jest.fn(async (userId: string) => Object.values(store.tasks).filter((t: any) => t.userId === userId)),
    getAllPublicKnowledgeBaseTasks: jest.fn(async () => Object.values(store.tasks).filter((t: any) => t.knowledgeBaseType === 'public')),
  },
}));
jest.mock('../../../utils/secretsManager', () => ({ getGCSPPrivateKey: jest.fn(), getSecret: jest.fn() }));

import { createHash } from 'node:crypto';
import { mcpToolRegistry } from '../registry';
import '../apiTools';
import '../workflowTools';
import { DEFAULT_API_KEY_SCOPES, effectiveApiKeyScopes, findApiKeyOnlyToolCall, findApiKeyOnlyToolCallForNonKey, findScopeDenial } from '../apiKeyScopes';
import { AGENT_EXECUTION_TOOLS } from '../agentExecutionTools';
import { getListedToolDefinitions } from '../toolDiscovery';
import { KB_WRITE_REQUEST_REF_MAX_CHARS } from '../kbWriteGate';

const WRITER = 'writer-1';
const MEMBER = 'member-2';
const OUTSIDER = 'outsider-9';
const ORG = 'org-1';
const ALL_KNOWLEDGE = ['knowledge:write', 'knowledge:delete'];
const keyCtx = (scopes: string[] = ALL_KNOWLEDGE, extra: Record<string, unknown> = {}) => ({
  userId: WRITER, externalMcp: true, isInternal: false, authMethod: 'api_key', apiKeyId: 'key-1', apiKeyScopes: scopes, ...extra,
});
const OAUTH_CTX = { userId: WRITER, externalMcp: true, isInternal: false, authMethod: 'oauth', oauthClientId: 'c1' };
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const lookup = (name: string) => mcpToolRegistry.getTool(name);
const rpc = (name: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });

async function call(name: string, args: any, context: any = keyCtx()): Promise<any> {
  const r: any = await mcpToolRegistry.execute(name, args, context);
  return JSON.parse(r.content[0].text);
}

function seed() {
  store.users = {
    [WRITER]: { userId: WRITER, orgId: ORG, orgRole: 'member' },
    [MEMBER]: { userId: MEMBER, orgId: ORG, orgRole: 'member' },
    [OUTSIDER]: { userId: OUTSIDER, orgId: 'org-other', orgRole: 'owner' },
  };
  store.orgs = {
    [ORG]: { orgId: ORG, ownerUserId: 'someone-else', shareSettings: { knowledgeBase: { enabled: true, editors: [] } } },
    'org-other': { orgId: 'org-other', ownerUserId: OUTSIDER },
  };
  store.tasks = {
    'kb-own': { taskId: 'kb-own', name: 'Writer KB', userId: WRITER, knowledgeBaseSize: 5, knowledgeBaseFiles: [{ filename: 'notes.md', size: 3, key: 'tasks/kb-own/knowledge-base-files/0_notes.md' }] },
    'kb-other-org': { taskId: 'kb-other-org', name: 'Other org KB', userId: OUTSIDER, knowledgeBaseSize: 5, knowledgeBaseFiles: [{ filename: 'secret.md', size: 3, key: 'tasks/kb-other-org/knowledge-base-files/0_secret.md' }] },
  };
}

/** The KB routes, writing the same task store the db reads return. */
function fakeBackend() {
  mockMcpFetch.mockImplementation(async ({ method, path, body }: any) => {
    const taskGet = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (method === 'GET' && taskGet) {
      const t = store.tasks[decodeURIComponent(taskGet[1])];
      if (!t) throw new Error('API error (404): Task not found');
      return JSON.parse(JSON.stringify(t));
    }
    if (path === '/api/emma/attach-knowledge-base-files') {
      const t = store.tasks[body.task_id];
      for (const f of body.files) t.knowledgeBaseFiles.push({ filename: f.name, size: bytes(f.content), key: `tasks/${t.taskId}/knowledge-base-files/1_${f.name}` });
      return { success: true };
    }
    if (path === '/api/emma/update-knowledge-base-file') {
      const t = store.tasks[body.task_id];
      t.knowledgeBaseFiles.find((f: any) => f.filename === body.file_name).size = bytes(body.content);
      return { success: true };
    }
    const del = path.match(/^\/api\/tasks\/([^/]+)\/knowledge-base\/files\/(.+)$/);
    if (method === 'DELETE' && del) {
      const t = store.tasks[decodeURIComponent(del[1])];
      t.knowledgeBaseFiles = t.knowledgeBaseFiles.filter((f: any) => f.key !== decodeURIComponent(del[2]));
      return { message: 'File deleted successfully' };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
}

const writes = () => mockMcpFetch.mock.calls.map(([o]) => o).filter((o: any) => o.method !== 'GET');
let auditLines: any[];
let rawAuditLines: string[];
/** Everything written to any console channel during the test, as text. */
let consoleText: string[];
let infoSpy: jest.SpyInstance;
const CONSOLE_CHANNELS = ['log', 'info', 'warn', 'error', 'debug'] as const;
let channelSpies: jest.SpyInstance[];
const asText = (v: unknown) => {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.message}\n${v.stack ?? ''}`;
  try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
};

beforeEach(() => {
  jest.clearAllMocks();
  seed();
  fakeBackend();
  mockGetUsableKey.mockResolvedValue({ scopes: ALL_KNOWLEDGE, orgId: ORG });
  mockGetUserByIdConsistent.mockImplementation(async (id: string) => store.users[id] ?? undefined);
  auditLines = [];
  rawAuditLines = [];
  consoleText = [];
  channelSpies = CONSOLE_CHANNELS.filter((c) => c !== 'info').map((c) =>
    jest.spyOn(console, c).mockImplementation((...args: any[]) => { consoleText.push(args.map(asText).join(' ')); }));
  infoSpy = jest.spyOn(console, 'info').mockImplementation((...args: any[]) => {
    consoleText.push(args.map(asText).join(' '));
    const line = args[0];
    try {
      const parsed = JSON.parse(line);
      if (parsed?.event === 'mcp_kb_write') {
        auditLines.push(parsed);
        rawAuditLines.push(line);
      }
    } catch { /* not an audit line */ }
  });
});
afterEach(() => {
  infoSpy.mockRestore();
  for (const spy of channelSpies) spy.mockRestore();
});

const CREATE = { kb_id: 'kb-own', file_name: 'brief.md', content: '# Brief for the team, written by the outside agent', request_ref: 'https://slack.example/p123' };
const UPDATE = { kb_id: 'kb-own', file_name: 'notes.md', content: 'new notes', request_ref: 'TICKET-7' };
const DELETE = { kb_id: 'kb-own', file_name: 'notes.md', request_ref: 'TICKET-8' };

const EXECUTE_KEY = ['tools:read', 'tools:execute'];
const SLICE = 12;
/**
 * Fails if any 12-character slice of the content (the whole content when shorter; no newlines or quotes, so JSON escaping cannot hide it)
 * appears in anything written to console.log/info/warn/error/debug, the audit line included.
 */
function expectNoContent(content: string) {
  expect(content).not.toMatch(/[\n"\\]/);
  expect(auditLines.length).toBeGreaterThan(0);
  expect(consoleText.length).toBeGreaterThan(0);
  const slices = content.length <= SLICE
    ? [content]
    : Array.from({ length: content.length - SLICE + 1 }, (_v, i) => content.slice(i, i + SLICE));
  for (const text of consoleText) {
    for (const slice of slices) {
      if (text.includes(slice)) throw new Error(`content slice ${JSON.stringify(slice)} was written to the console: ${text.slice(0, 300)}`);
    }
  }
}
const NO_REF = (args: Record<string, unknown>) => { const { request_ref: _r, ...rest } = args; return rest; };

describe('existing callers keep the knowledge-base writes exactly as before', () => {
  it.each(['create_knowledge_base_file', 'update_knowledge_base_file_content', 'delete_knowledge_base_file'])(
    '%s: a tools:execute key and a legacy no-scope key pass the MCP boundary; a tools:read-only key does not',
    (tool) => {
      expect(findScopeDenial(rpc(tool), EXECUTE_KEY, lookup)).toBeNull();
      expect(findScopeDenial(rpc(tool), ['tools:execute'], lookup)).toBeNull();
      expect(findScopeDenial(rpc(tool), ['tools:read'], lookup)).toEqual({ tool, requiredScope: 'tools:execute' });
      // OAuth and anonymous boundary checks do not single them out.
      expect(findApiKeyOnlyToolCallForNonKey(rpc(tool), lookup)).toBeNull();
      expect(findApiKeyOnlyToolCall(rpc(tool), lookup)).toBeNull();
    },
  );

  it.each([
    ['a tools:execute key', keyCtx(EXECUTE_KEY), 'api_key', 'key-1'],
    // mcpServer.ts resolves a key stored without scopes to the defaults (effectiveApiKeyScopes) before any tool runs.
    ['a legacy key with no stored scopes', keyCtx(effectiveApiKeyScopes(undefined)), 'api_key', 'key-1'],
    ['an OAuth client', OAUTH_CTX, 'oauth', undefined],
  ])('%s calls create, update and delete without request_ref, and each call is audited', async (_label, ctx, authMethod, keyId) => {
    expect(await call('create_knowledge_base_file', NO_REF(CREATE), ctx)).toMatchObject({ success: true });
    expect(await call('update_knowledge_base_file_content', NO_REF(UPDATE), ctx)).toMatchObject({ success: true });
    expect(await call('delete_knowledge_base_file', NO_REF(DELETE), ctx)).toMatchObject({ success: true, deleted: true });
    expect(mockGetUsableKey).not.toHaveBeenCalled();
    expect(auditLines.map((l) => [l.tool, l.outcome])).toEqual([
      ['create_knowledge_base_file', 'ok'], ['update_knowledge_base_file_content', 'ok'], ['delete_knowledge_base_file', 'ok'],
    ]);
    for (const line of auditLines) {
      expect(line.authMethod).toBe(authMethod);
      expect(line.keyId).toBe(keyId);
      expect(line.requestRef).toBeUndefined();
    }
    expect(auditLines[0]).toMatchObject({ contentSha256: sha(CREATE.content), contentBytes: bytes(CREATE.content) });
    expectNoContent(CREATE.content);
    expectNoContent(UPDATE.content);
  });

  it('a request_ref from an existing caller is logged, not required to be well-formed', async () => {
    expect(await call('create_knowledge_base_file', CREATE, OAUTH_CTX)).toMatchObject({ success: true });
    expect(auditLines[0]).toMatchObject({ outcome: 'ok', authMethod: 'oauth', requestRef: CREATE.request_ref });
    expect(await call('update_knowledge_base_file_content', { ...UPDATE, request_ref: '   ' }, keyCtx(EXECUTE_KEY))).toMatchObject({ success: true });
  });

  it('request_ref is in the schema but not required', () => {
    for (const tool of ['create_knowledge_base_file', 'update_knowledge_base_file_content', 'delete_knowledge_base_file']) {
      const schema = lookup(tool)!.definition.inputSchema;
      expect(schema.properties.request_ref).toBeDefined();
      expect(schema.required).not.toContain('request_ref');
    }
  });

  it('in-process callers (Emma, the portal) need no request_ref and are not re-checked, but are audited', async () => {
    const res = await call('create_knowledge_base_file', { kb_id: 'kb-own', file_name: 'internal.md', content: 'x' }, { userId: WRITER });
    expect(res.success).toBe(true);
    expect(mockGetUsableKey).not.toHaveBeenCalled();
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'ok', authMethod: 'internal', userId: WRITER })]);
  });
});

describe('a narrow knowledge key (knowledge:* without tools:execute)', () => {
  it.each([
    ['create_knowledge_base_file', 'knowledge:write'],
    ['update_knowledge_base_file_content', 'knowledge:write'],
    ['delete_knowledge_base_file', 'knowledge:delete'],
  ])('%s: a key holding only %s (or with tools:read) passes the MCP boundary', (tool, scope) => {
    expect(findScopeDenial(rpc(tool), [scope], lookup)).toBeNull();
    expect(findScopeDenial(rpc(tool), ['tools:read', scope], lookup)).toBeNull();
  });

  it('knowledge:write alone cannot delete; knowledge:delete can', async () => {
    expect(findScopeDenial(rpc('delete_knowledge_base_file'), ['knowledge:write', 'tools:read'], lookup))
      .toEqual({ tool: 'delete_knowledge_base_file', requiredScope: 'tools:execute' });
    const refused = await call('delete_knowledge_base_file', DELETE, keyCtx(['knowledge:write']));
    expect(refused).toMatchObject({ success: false, reason: 'scope' });
    expect(writes()).toEqual([]);

    const ok = await call('delete_knowledge_base_file', DELETE, keyCtx(['knowledge:delete']));
    expect(ok).toMatchObject({ success: true, deleted: true });
  });

  it('knowledge:delete alone cannot create or update', async () => {
    for (const [tool, args] of [['create_knowledge_base_file', CREATE], ['update_knowledge_base_file_content', UPDATE]] as const) {
      expect(findScopeDenial(rpc(tool), ['knowledge:delete'], lookup)).toEqual({ tool, requiredScope: 'tools:execute' });
      expect(await call(tool, args, keyCtx(['knowledge:delete']))).toMatchObject({ success: false, reason: 'scope' });
    }
    expect(writes()).toEqual([]);
  });

  it('an expired or revoked key (the stored key is no longer usable) is refused', async () => {
    mockGetUsableKey.mockResolvedValue(null);
    expect(await call('create_knowledge_base_file', CREATE)).toMatchObject({ success: false, reason: 'key_inactive' });
    expect(mockGetUsableKey).toHaveBeenCalledWith('key-1', WRITER);
    expect(writes()).toEqual([]);
  });

  it('a key whose stored scopes no longer hold the scope is refused even if the session still says so', async () => {
    mockGetUsableKey.mockResolvedValue({ scopes: ['tools:read'], orgId: ORG });
    expect(await call('update_knowledge_base_file_content', UPDATE)).toMatchObject({ success: false, reason: 'scope_withdrawn' });
    expect(writes()).toEqual([]);
  });

  it('a key that cannot be re-read is refused (fails closed)', async () => {
    mockGetUsableKey.mockRejectedValue(new Error('dynamo down'));
    expect(await call('create_knowledge_base_file', CREATE)).toMatchObject({ success: false, reason: 'key_unverified' });
    expect(writes()).toEqual([]);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['not text', 42],
    ['too long', 'x'.repeat(KB_WRITE_REQUEST_REF_MAX_CHARS + 1)],
  ])('a %s request_ref is refused on every write tool', async (_label, ref) => {
    for (const [tool, args] of [['create_knowledge_base_file', CREATE], ['update_knowledge_base_file_content', UPDATE], ['delete_knowledge_base_file', DELETE]] as const) {
      const res = await call(tool, { ...args, request_ref: ref });
      expect(res).toMatchObject({ success: false, refused: true, reason: 'request_ref' });
    }
    expect(writes()).toEqual([]);
  });

  it('an api_key context with no key id is refused (not_api_key)', async () => {
    const res = await call('create_knowledge_base_file', CREATE, keyCtx(['knowledge:write'], { apiKeyId: undefined }));
    expect(res).toMatchObject({ success: false, refused: true, reason: 'not_api_key' });
    expect(writes()).toEqual([]);
    expect(mockGetUsableKey).not.toHaveBeenCalled();
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'refused', reason: 'not_api_key' })]);
  });

  it('a request_ref of exactly the maximum length is accepted', async () => {
    const res = await call('create_knowledge_base_file', { ...CREATE, request_ref: 'r'.repeat(KB_WRITE_REQUEST_REF_MAX_CHARS) });
    expect(res.success).toBe(true);
  });

});

describe('scopes missing from an api_key context fail closed; a legacy key keeps working', () => {
  it('the legacy default is applied upstream: a key stored without scopes resolves to tools:read + tools:execute', () => {
    expect(effectiveApiKeyScopes(undefined)).toEqual(DEFAULT_API_KEY_SCOPES);
    expect(DEFAULT_API_KEY_SCOPES).toContain('tools:execute');
  });

  it.each([
    ['create_knowledge_base_file', CREATE],
    ['update_knowledge_base_file_content', UPDATE],
    ['delete_knowledge_base_file', DELETE],
  ])('%s from an api_key context with no apiKeyScopes is refused, not treated as tools:execute', async (tool, args) => {
    const res = await call(tool, args, keyCtx(undefined as any, { apiKeyScopes: undefined }));
    expect(res).toMatchObject({ success: false, refused: true, reason: 'scope' });
    expect(writes()).toEqual([]);
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'refused', reason: 'scope', authMethod: 'api_key' })]);
  });

  it('the same key with the defaults resolved writes as before, with no request_ref and no key re-read', async () => {
    expect(await call('create_knowledge_base_file', NO_REF(CREATE), keyCtx(effectiveApiKeyScopes(undefined)))).toMatchObject({ success: true });
    expect(mockGetUsableKey).not.toHaveBeenCalled();
  });
});

describe('a key never writes another org\'s knowledge base', () => {
  it.each([
    ['create_knowledge_base_file', { ...CREATE, kb_id: 'kb-other-org' }],
    ['update_knowledge_base_file_content', { ...UPDATE, kb_id: 'kb-other-org', file_name: 'secret.md' }],
    ['delete_knowledge_base_file', { ...DELETE, kb_id: 'kb-other-org', file_name: 'secret.md' }],
  ])('%s on another org\'s KB answers not-found and writes nothing', async (tool, args) => {
    expect(await call(tool, args)).toEqual({ success: false, error: 'Knowledge base or file not found' });
    expect(writes()).toEqual([]);
    expect(store.tasks['kb-other-org'].knowledgeBaseFiles).toHaveLength(1);
  });

  it('a key minted for an org is refused once its user is in another org', async () => {
    store.users[WRITER].orgId = 'org-other';
    expect(await call('create_knowledge_base_file', CREATE)).toMatchObject({ success: false, reason: 'org_mismatch' });
    expect(writes()).toEqual([]);
    expect(auditLines[0]).toMatchObject({ outcome: 'refused', reason: 'org_mismatch', orgId: 'org-other' });
  });

  it('the org is read consistently, and a key whose user\'s org cannot be read is refused (org_unverified)', async () => {
    expect((await call('create_knowledge_base_file', CREATE)).success).toBe(true);
    expect(mockGetUserByIdConsistent).toHaveBeenCalledWith(WRITER);
    mockGetUserByIdConsistent.mockRejectedValue(new Error('dynamo down'));
    mockMcpFetch.mockClear();
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect(await call('update_knowledge_base_file_content', UPDATE)).toMatchObject({ success: false, refused: true, reason: 'org_unverified' });
    expect(writes()).toEqual([]);
  });

  it.each([
    ['the user is in an org', ORG],
    ['the user is in no org', undefined],
  ])('a knowledge key stored without orgId is refused (fails closed) when %s', async (_label, userOrg) => {
    mockGetUsableKey.mockResolvedValue({ scopes: ALL_KNOWLEDGE });
    store.users[WRITER].orgId = userOrg;
    for (const [tool, args] of [['create_knowledge_base_file', CREATE], ['update_knowledge_base_file_content', UPDATE], ['delete_knowledge_base_file', DELETE]] as const) {
      expect(await call(tool, args)).toMatchObject({ success: false, refused: true, reason: 'org_missing' });
    }
    expect(writes()).toEqual([]);
  });

  it('an owner-minted key (orgId stamped, approvedBy the owner) writes while its user is in that org, and is refused once they leave', async () => {
    mockGetUsableKey.mockResolvedValue({ scopes: ALL_KNOWLEDGE, orgId: ORG, approvedBy: WRITER });
    expect((await call('create_knowledge_base_file', CREATE)).success).toBe(true);
    store.users[WRITER].orgId = undefined;
    expect(await call('create_knowledge_base_file', CREATE)).toMatchObject({ success: false, reason: 'org_mismatch' });
  });
});

describe('a knowledge key cannot start an Emma run', () => {
  const KNOWLEDGE_KEY = ['knowledge:write', 'knowledge:delete', 'tools:read'];

  it.each(AGENT_EXECUTION_TOOLS)('%s is refused to a knowledge key (with tools:read)', (tool) => {
    expect(mcpToolRegistry.getTool(tool)).toBeDefined();
    expect(findScopeDenial(rpc(tool), KNOWLEDGE_KEY, lookup)).not.toBeNull();
  });

  it('emma_send_message in particular', () => {
    expect(findScopeDenial(rpc('emma_send_message'), KNOWLEDGE_KEY, lookup)).toEqual({ tool: 'emma_send_message', requiredScope: 'tools:execute' });
  });

  it('tools/list offers a knowledge key its write tools, and no agent-run tool is callable from that list', () => {
    const listed = getListedToolDefinitions(KNOWLEDGE_KEY).map((d: any) => d.name);
    expect(listed).toEqual(expect.arrayContaining(['create_knowledge_base_file', 'update_knowledge_base_file_content', 'delete_knowledge_base_file']));
    expect(getListedToolDefinitions(['knowledge:write']).map((d: any) => d.name)).not.toContain('delete_knowledge_base_file');
    for (const name of listed) {
      if (AGENT_EXECUTION_TOOLS.includes(name)) expect(findScopeDenial(rpc(name), KNOWLEDGE_KEY, lookup)).not.toBeNull();
    }
  });
});

describe('list_knowledge_bases: a knowledge key can find its kb_id', () => {
  it('stays registered and annotated exactly as before (not read-only)', () => {
    expect(lookup('list_knowledge_bases')?.readOnly).toBeUndefined();
  });

  it.each([
    [['knowledge:write']], [['knowledge:delete']], [['tools:read', 'knowledge:write']], [['tools:read', 'knowledge:delete']],
  ])('a key holding %j may call it', (scopes) => {
    expect(findScopeDenial(rpc('list_knowledge_bases'), scopes, lookup)).toBeNull();
  });

  it('a tools:read-only key without a knowledge scope is still refused it', () => {
    expect(findScopeDenial(rpc('list_knowledge_bases'), ['tools:read'], lookup)).toEqual({ tool: 'list_knowledge_bases', requiredScope: 'tools:execute' });
    expect(findScopeDenial(rpc('list_knowledge_bases'), ['tools:read', 'memory:org'], lookup)).not.toBeNull();
  });

  function seedListing() {
    store.tasks['kb-own-public'] = { taskId: 'kb-own-public', name: 'Writer public KB', userId: WRITER, knowledgeBaseType: 'public', knowledgeBaseSize: 1, knowledgeBaseFiles: [] };
    store.tasks['kb-member'] = { taskId: 'kb-member', name: 'Shared by the org', userId: MEMBER, knowledgeBaseSize: 1, knowledgeBaseFiles: [] };
    store.tasks['kb-public'] = { taskId: 'kb-public', name: 'Someone public', userId: OUTSIDER, knowledgeBaseType: 'public', knowledgeBaseSize: 1, knowledgeBaseFiles: [] };
  }

  it.each([
    [['knowledge:write']], [['knowledge:delete']], [['tools:read', 'knowledge:write']],
  ])('a %j key gets only its own private platform knowledge bases: no org-shared, public, Drive, ClickUp or Foreplay', async (scopes) => {
    seedListing();
    const res = await call('list_knowledge_bases', {}, keyCtx(scopes));
    expect(res).toMatchObject({ success: true, scope: 'own_private', totalKnowledgeBases: 1 });
    expect(res.knowledge_bases.map((k: any) => k.identifier)).toEqual(['kb-own']);
    expect(res.knowledge_bases[0]).toMatchObject({ type: 'private', files: [{ fileName: 'knowledge-base.txt', fileSize: 5 }, { fileName: 'notes.md', fileSize: 3 }] });
    // The full listing (which reads org-shared, public and every connected source) is never asked for.
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it('kb_type cannot widen a narrow key\'s listing', async () => {
    seedListing();
    for (const kb_type of ['public', 'google-drive', 'clickup', 'foreplay-board']) {
      const res = await call('list_knowledge_bases', { kb_type }, keyCtx(['knowledge:write']));
      expect(res.knowledge_bases.map((k: any) => k.identifier)).toEqual(['kb-own']);
    }
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it('an api_key context with no resolved scopes gets the narrow listing (fails closed)', async () => {
    seedListing();
    const res = await call('list_knowledge_bases', {}, keyCtx(undefined as any, { apiKeyScopes: undefined }));
    expect(res.scope).toBe('own_private');
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it('a narrow key with no userId in its context is answered "not tied to an account", and nothing is listed', async () => {
    seedListing();
    const res = await call('list_knowledge_bases', {}, keyCtx(['knowledge:write'], { userId: undefined }));
    expect(res).toEqual({ success: false, error: 'This API key is not tied to an account' });
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['a tools:execute key', keyCtx(EXECUTE_KEY)],
    ['a legacy key (defaults)', keyCtx(effectiveApiKeyScopes(undefined))],
    ['an OAuth client', OAUTH_CTX],
    // Only an outside (externalMcp) key is narrowed; an api_key context that is not external gets the full listing.
    ['an api_key context with knowledge scopes but no externalMcp', keyCtx(['knowledge:write'], { externalMcp: undefined })],
  ])('%s still gets the full listing from the route, as before', async (_label, ctx) => {
    mockMcpFetch.mockImplementationOnce(async () => ({ success: true, knowledge_bases: [{ identifier: 'kb-member', files: [] }] }));
    const res = await call('list_knowledge_bases', {}, ctx);
    expect(res.knowledge_bases[0].identifier).toBe('kb-member');
    expect(mockMcpFetch.mock.calls.map(([o]) => [o.method, o.path])).toEqual([['GET', '/api/emma/knowledge-bases']]);
  });
});

describe('tools/list offers a knowledge key what it needs to find and read a knowledge base', () => {
  const names = (scopes: string[]) => getListedToolDefinitions(scopes).map((d: any) => d.name);

  it.each([[['knowledge:write']], [['knowledge:delete']]])('%j: list_knowledge_bases is listed, read_knowledge_base_files is not', (scopes) => {
    expect(names(scopes)).toContain('list_knowledge_bases');
    expect(names(scopes)).not.toContain('read_knowledge_base_files');
  });

  it.each([[['tools:read', 'knowledge:write']], [['tools:read', 'knowledge:delete']]])('%j: both are listed', (scopes) => {
    expect(names(scopes)).toEqual(expect.arrayContaining(['list_knowledge_bases', 'read_knowledge_base_files']));
  });

  it('a key without a knowledge scope is offered neither', () => {
    for (const scopes of [['tools:read'], ['tools:read', 'tools:execute']]) {
      expect(names(scopes)).not.toContain('list_knowledge_bases');
      expect(names(scopes)).not.toContain('read_knowledge_base_files');
    }
  });
});

describe('audit line per attempt', () => {
  it.each([
    ['create_knowledge_base_file', CREATE],
    ['update_knowledge_base_file_content', UPDATE],
    ['delete_knowledge_base_file', DELETE],
  ])('a successful %s writes one ok line: key, user, org, tool, file, request_ref, content hash; never the content', async (tool, args) => {
    const res = await call(tool, args);
    expect(res.success).toBe(true);
    expect(auditLines).toHaveLength(1);
    const line = auditLines[0];
    expect(line).toMatchObject({
      event: 'mcp_kb_write', tool, outcome: 'ok', keyId: 'key-1', userId: WRITER, orgId: ORG,
      kbId: 'kb-own', fileName: args.file_name, requestRef: args.request_ref,
    });
    if ('content' in args) {
      expect(line).toMatchObject({ contentSha256: sha(String(args.content)), contentBytes: bytes(String(args.content)) });
      expectNoContent(String(args.content));
    } else {
      expect(line.contentSha256).toBeUndefined();
    }
  });

  it('a refusal is audited too, without the content', async () => {
    await call('create_knowledge_base_file', { ...CREATE, request_ref: undefined });
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'refused', reason: 'request_ref', keyId: 'key-1', orgId: ORG })]);
    expect(auditLines[0]).toMatchObject({ contentSha256: sha(CREATE.content) });
    expectNoContent(CREATE.content);
  });

  it('a write the route rejects is audited failed, without the content on any console channel', async () => {
    mockMcpFetch.mockImplementation(async ({ method, path }: any) => {
      if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
      if (path === '/api/emma/attach-knowledge-base-files') return { success: false, error: 'GCS write failed' };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const res = await call('create_knowledge_base_file', CREATE);
    expect(res).toMatchObject({ success: false, error: 'GCS write failed' });
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'failed', error: 'GCS write failed' })]);
    expectNoContent(CREATE.content);
  });

  it('a write that throws is audited error, without the content on any console channel', async () => {
    mockMcpFetch.mockImplementation(async ({ method }: any) => {
      if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
      throw new Error('API error (500): boom');
    });
    await expect(mcpToolRegistry.execute('create_knowledge_base_file', CREATE, keyCtx())).rejects.toThrow();
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'error' })]);
    expectNoContent(CREATE.content);
  });

  it('a write that lands but is not confirmed on read-back is audited unconfirmed, not failed', async () => {
    // The route answers success but the stored file does not show the new size.
    mockMcpFetch.mockImplementation(async ({ method, path }: any) => {
      if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
      if (path === '/api/emma/update-knowledge-base-file') return { success: true };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const res = await call('update_knowledge_base_file_content', { ...UPDATE, content: 'a longer body than before, never confirmed' });
    expect(res).toMatchObject({ success: false, error: 'Write could not be verified on read-back' });
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'unconfirmed', error: 'Write could not be verified on read-back', storedKbId: 'kb-own' })]);
    expectNoContent('a longer body than before, never confirmed');
  });

  it('a delete the route accepts but read-back still shows is audited unconfirmed', async () => {
    mockMcpFetch.mockImplementation(async ({ method }: any) => {
      if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
      return { message: 'File deleted successfully' };
    });
    const res = await call('delete_knowledge_base_file', DELETE);
    expect(res).toMatchObject({ success: false, error: 'Delete could not be confirmed on read-back' });
    expect(auditLines).toEqual([expect.objectContaining({ outcome: 'unconfirmed', error: 'Delete could not be confirmed on read-back' })]);
  });

  describe.each([
    ['a tools:execute key', () => keyCtx(EXECUTE_KEY), 'api_key'],
    ['an OAuth client', () => OAUTH_CTX, 'oauth'],
    ['an in-process caller', () => ({ userId: WRITER }), 'internal'],
  ])('ungated: %s', (_label, ctx, authMethod) => {
    it('a write the route rejects is audited failed, without the content on any console channel', async () => {
      mockMcpFetch.mockImplementation(async ({ method, path }: any) => {
        if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
        if (path === '/api/emma/attach-knowledge-base-files') return { success: false, error: 'GCS write failed' };
        throw new Error(`unexpected ${method} ${path}`);
      });
      expect(await call('create_knowledge_base_file', CREATE, ctx())).toMatchObject({ success: false, error: 'GCS write failed' });
      expect(auditLines).toEqual([expect.objectContaining({ outcome: 'failed', authMethod })]);
      expectNoContent(CREATE.content);
    });

    it('a write that throws is audited error, without the content on any console channel', async () => {
      mockMcpFetch.mockImplementation(async ({ method }: any) => {
        if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
        throw new Error('API error (500): boom');
      });
      await expect(mcpToolRegistry.execute('create_knowledge_base_file', CREATE, ctx())).rejects.toThrow();
      expect(auditLines).toEqual([expect.objectContaining({ outcome: 'error', authMethod })]);
      expectNoContent(CREATE.content);
    });

    it('a write not confirmed on read-back is audited unconfirmed, without the content on any console channel', async () => {
      const content = 'a longer body than before, never confirmed';
      mockMcpFetch.mockImplementation(async ({ method, path }: any) => {
        if (method === 'GET') return JSON.parse(JSON.stringify(store.tasks['kb-own']));
        if (path === '/api/emma/update-knowledge-base-file') return { success: true };
        throw new Error(`unexpected ${method} ${path}`);
      });
      expect(await call('update_knowledge_base_file_content', { ...UPDATE, content }, ctx())).toMatchObject({ success: false });
      expect(auditLines).toEqual([expect.objectContaining({ outcome: 'unconfirmed', authMethod })]);
      expectNoContent(content);
    });
  });

  it('content over 1 MiB is measured, not hashed, and the tool refuses it', async () => {
    const big = 'a'.repeat(1024 * 1024 + 1);
    const res = await call('create_knowledge_base_file', { ...CREATE, content: big });
    expect(res.success).toBe(false);
    expect(writes()).toEqual([]);
    expect(auditLines).toHaveLength(1);
    expect(auditLines[0]).toMatchObject({ contentBytes: 1024 * 1024 + 1, contentTooLarge: true });
    expect(auditLines[0].contentSha256).toBeUndefined();
  });

  it('content of exactly 1 MiB is still hashed', async () => {
    const max = 'b'.repeat(1024 * 1024);
    await call('create_knowledge_base_file', { ...CREATE, content: max });
    expect(auditLines[0]).toMatchObject({ contentSha256: sha(max), contentBytes: 1024 * 1024 });
    expect(auditLines[0].contentTooLarge).toBeUndefined();
  });
});

describe('a write lands where Emma reads the org\'s knowledge', () => {
  it('another member of the same org sees the file through Emma\'s list_knowledge_base_files read path', async () => {
    const res = await call('create_knowledge_base_file', CREATE);
    expect(res.success).toBe(true);

    const knowledgeBaseImpl = await import('../../../emma/impl/knowledgeBase');
    const listing = await knowledgeBaseImpl.listKnowledgeBaseFiles(MEMBER, { kb_type: 'private' });
    const kb = listing.knowledge_bases.find((k: any) => k.identifier === 'kb-own');
    expect(kb).toBeDefined();
    expect(kb.files.map((f: any) => f.fileName)).toContain('brief.md');

    // ...and someone outside the org does not.
    const outsider = await knowledgeBaseImpl.listKnowledgeBaseFiles(OUTSIDER, { kb_type: 'private' });
    expect(outsider.knowledge_bases.map((k: any) => k.identifier)).not.toContain('kb-own');
  });

  it('with the org\'s knowledge sharing turned off, a plain member does not see the agent-written file', async () => {
    store.orgs[ORG].shareSettings.knowledgeBase.enabled = false;
    expect((await call('create_knowledge_base_file', CREATE)).success).toBe(true);

    const knowledgeBaseImpl = await import('../../../emma/impl/knowledgeBase');
    const listing = await knowledgeBaseImpl.listKnowledgeBaseFiles(MEMBER, { kb_type: 'private' });
    expect(listing.knowledge_bases.map((k: any) => k.identifier)).not.toContain('kb-own');
    // The writer still sees their own.
    const own = await knowledgeBaseImpl.listKnowledgeBaseFiles(WRITER, { kb_type: 'private' });
    expect(own.knowledge_bases.find((k: any) => k.identifier === 'kb-own')?.files.map((f: any) => f.fileName)).toContain('brief.md');
  });
});
