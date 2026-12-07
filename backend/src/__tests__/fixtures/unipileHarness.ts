/**
 * ENG-2840 test harness. The real routers, tool handlers, outreach service and Unipile SDK run
 * unchanged; only storage and outgoing HTTP are replaced.
 */

export const UNIPILE_HOST = 'unipile.test.invalid';

type Row = Record<string, any>;

export const store = {
  users: new Map<string, Row>(),
  orgs: new Map<string, Row>(),
  settings: new Map<string, string>(),
  lists: new Map<string, Row>(),
  leads: new Map<string, Row>(),
  connections: [] as Array<{ accountId: string; publicProfileUrl: string; connectedAt: number }>,
  cache: new Map<string, Row>(),
  emailEvents: [] as Row[],
  syncStamps: [] as Array<{ listId: string; leadId: string }>,
  schedules: [] as Row[],
  pendingInvitations: [] as Row[],
  engagements: [] as Array<{ listId: string; eventType: string }>,
};

export interface ProviderRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}

export const provider = {
  requests: [] as ProviderRequest[],
  /** Accounts the stand-in provider knows. An id that is not here answers 404. */
  accounts: new Map<string, Row>(),
  /** Force a status for GET /accounts/:id. */
  accountFailures: new Map<string, number>(),
  /** Fail every profile and company lookup made through an account, its session preflight apart. */
  lookupFailures: new Map<string, { status: number; type: string; title: string }>(),
  /** The one conversation the stand-in holds, whoever asks. */
  messages: [] as Row[],
  /** Report every looked-up profile as a connection of whoever asks, so a message may go to it. */
  firstDegree: false,
};

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

export const MINUTE = 60 * 1000;

export function providerAccount(id: string, ageMs: number, over: Row = {}): Row {
  return {
    object: 'Account',
    id,
    type: 'LINKEDIN',
    name: `Name of ${id}`,
    created_at: new Date(Date.now() - ageMs).toISOString(),
    sources: [],
    connection_params: { im: { id: `member-${id}`, username: `user-${id}`, publicIdentifier: `slug-${id}` } },
    ...over,
  };
}

export function unipileRow(accountId: string, over: Row = {}): Row {
  const { config, ...rest } = over;
  return {
    platform: 'unipile',
    account_id: accountId,
    account_name: `Row ${accountId}`,
    config: { account_type: 'personal', unipile_account_id: accountId, ...(config || {}) },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

export function addUser(userId: string, accounts: Row[] = [], over: Row = {}): void {
  store.users.set(userId, { userId, email: `${userId}@example.com`, connected_accounts: accounts, ...over });
}

export function accountsOf(userId: string): Row[] {
  return store.users.get(userId)?.connected_accounts ?? [];
}

export function accountIdsOf(userId: string): string[] {
  return accountsOf(userId).map((a) => a.account_id);
}

export function setSitePool(entries: Array<{ account_id: string; enabled?: boolean }>): void {
  store.settings.set(
    'site-wide-unipile-accounts',
    JSON.stringify(entries.map((e) => ({ account_name: e.account_id, enabled: true, ...e }))),
  );
}

/** Requests that act on, or read through, the given provider account id. */
export function requestsNaming(accountId: string): ProviderRequest[] {
  return provider.requests.filter(
    (r) => r.path.includes(accountId) || r.query.get('account_id') === accountId || r.body?.account_id === accountId,
  );
}

export function requestLines(): string[] {
  return provider.requests.map((r) => `${r.method} ${r.path}`);
}

function installProvider(): void {
  global.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== UNIPILE_HOST) throw new Error(`unexpected outgoing host ${url.hostname}`);
    const method = String(init.method || 'GET').toUpperCase();
    let body: any = init.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { /* keep the raw string */ }
    }
    const path = url.pathname;
    provider.requests.push({ method, path, query: url.searchParams, body });
    const reply = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    const account = path.match(/^\/api\/v1\/accounts\/([^/]+)$/);
    if (account && method === 'GET') {
      const id = decodeURIComponent(account[1]);
      const forced = provider.accountFailures.get(id);
      if (forced) return reply(forced, { status: forced, type: 'errors/unexpected_error', title: 'Provider failure' });
      const record = provider.accounts.get(id);
      return record
        ? reply(200, record)
        : reply(404, { status: 404, type: 'errors/resource_not_found', title: 'Resource not found' });
    }
    if (account && method === 'DELETE') return reply(200, { object: 'AccountDeleted' });
    if (path === '/api/v1/hosted/accounts/link') {
      return reply(201, { object: 'HostedAuthURL', url: 'https://account.unipile.test.invalid/link' });
    }
    const profile = path.match(/^\/api\/v1\/users\/([^/]+)$/);
    // Nobody is known under an id with stray spaces around it, or under these lower-cased ones.
    const misspelled = (slug: string) =>
      slug !== slug.trim() || ['acocaseexact', 'casefirm', 'acocaseagain', 'casefirmagain'].includes(slug);
    const unknown = () => reply(404, { status: 404, type: 'errors/resource_not_found', title: 'Resource not found' });
    const failing = provider.lookupFailures.get(url.searchParams.get('account_id') ?? '');
    const company = path.match(/^\/api\/v1\/linkedin\/company\/([^/]+)$/);
    if (company && method === 'GET') {
      const slug = decodeURIComponent(company[1]);
      if (failing) return reply(failing.status, failing);
      return misspelled(slug)
        ? unknown()
        : reply(200, { object: 'CompanyProfile', id: `id-${slug}`, public_identifier: slug, name: slug });
    }
    if (profile && method === 'GET' && profile[1] !== 'relations') {
      const slug = decodeURIComponent(profile[1]);
      if (failing && !slug.startsWith('slug-')) return reply(failing.status, failing);
      if (misspelled(slug)) return unknown();
      return reply(200, {
        object: 'UserProfile',
        provider_id: `ACo-${slug}`,
        public_identifier: slug,
        public_profile_url: `https://www.linkedin.com/in/${slug}`,
        ...(provider.firstDegree ? { network_distance: 'FIRST_DEGREE' } : {}),
      });
    }
    if (path === '/api/v1/chats' && method === 'POST') {
      return reply(201, { object: 'ChatStarted', chat_id: 'chat-new', message_id: 'message-new' });
    }
    if (/^\/api\/v1\/chat_attendees\/[^/]+\/chats$/.test(path)) {
      return reply(200, { object: 'ChatList', items: provider.messages.length ? [{ id: 'chat-1' }] : [], cursor: null });
    }
    if (/^\/api\/v1\/chats\/[^/]+\/messages$/.test(path)) {
      return reply(200, { object: 'MessageList', items: provider.messages, cursor: null });
    }
    return reply(200, { object: 'List', items: [], cursor: null });
  }) as typeof fetch;
}

export function resetWorld(): void {
  store.users.clear();
  store.orgs.clear();
  store.settings.clear();
  store.lists.clear();
  store.leads.clear();
  store.cache.clear();
  store.connections.length = 0;
  store.emailEvents.length = 0;
  store.syncStamps.length = 0;
  store.schedules.length = 0;
  store.pendingInvitations.length = 0;
  store.engagements.length = 0;
  provider.messages.length = 0;
  provider.requests.length = 0;
  provider.accounts.clear();
  provider.accountFailures.clear();
  provider.lookupFailures.clear();
  provider.firstDegree = false;
  installProvider();
}

/** The save-account route backs off 1.5s and 3s between provider lookups. */
export function skipRetryDelays(): jest.SpyInstance {
  const real = global.setTimeout;
  return jest.spyOn(global, 'setTimeout').mockImplementation(
    ((fn: any, ms?: number, ...rest: any[]) => real(fn, ms === 1500 || ms === 3000 ? 0 : ms, ...rest)) as any,
  );
}

// ─── Storage stand-ins (used from jest.mock factories) ──────────────────────

export function dbModule() {
  const getUser = async (userId: string) => clone(store.users.get(userId));
  return {
    userDb: {
      getUserById: getUser,
      getUserByIdConsistent: getUser,
      getUserByEmail: async (email: string) => clone([...store.users.values()].find((u) => u.email === email)),
      clearOrgMembership: async (userId: string) => {
        const user = store.users.get(userId);
        if (user) { delete user.orgId; delete user.orgRole; }
      },
      getAllUsers: async () => clone([...store.users.values()]),
      updateUser: async (userId: string, updates: Row) => {
        const user = store.users.get(userId);
        if (!user) return null;
        Object.assign(user, clone(updates));
        return clone(user);
      },
    },
    orgDb: {
      getOrgById: async (orgId: string) => clone(store.orgs.get(orgId)),
      getOrgMembers: async (orgId: string) => clone([...store.users.values()].filter((u) => u.orgId === orgId)),
      pruneEditorListsForUser: async () => undefined,
      claimOwnerChange: async () => true,
    },
    crmDb: {
      getLeadListById: async (listId: string) => clone(store.lists.get(listId)) ?? null,
      getLeadListsByUserId: async (userId: string) => clone([...store.lists.values()].filter((l) => l.userId === userId)),
      getLeadById: async (listId: string, leadId: string) => clone(store.leads.get(`${listId}/${leadId}`)) ?? null,
      findLeadByLinkedinInList: async (listId: string) =>
        clone([...store.leads.values()].find((l) => l.listId === listId)) ?? null,
      addLeadEngagement: async (listId: string, _leadId: string, engagement: Row) => {
        store.engagements.push({ listId, eventType: engagement.eventType });
      },
      updateLeadLinkedInSyncAt: async (listId: string, leadId: string) => { store.syncStamps.push({ listId, leadId }); },
      updateLeadList: async (listId: string, updates: Row) => {
        const list = store.lists.get(listId);
        if (list) Object.assign(list, clone(updates));
        return clone(list);
      },
      transferLeadListOwner: async (listId: string, newUserId: string) => {
        const list = store.lists.get(listId);
        if (list) list.userId = newUserId;
      },
      canOrgMemberAccessList: async (userId: string, list: Row) => {
        const orgId = store.users.get(userId)?.orgId;
        return list.userId === userId || (!!orgId && orgId === store.users.get(list.userId)?.orgId);
      },
      getLeadsByListId: async (listId: string) =>
        ({ items: clone([...store.leads.values()].filter((l) => l.listId === listId)), lastEvaluatedKey: undefined }),
      findLeadsByLinkedin: async (url: string) => clone([...store.leads.values()].filter((l) => l.linkedin === url)),
      getLeadEngagements: async () => ({ engagements: [] }),
      getLeadEngagementCount: async () => ({ total: 0, last7Days: 0, totalAllMessages: 0 }),
      setLeadFields: async () => undefined,
      updateLead: async () => undefined,
      getEnrichmentCacheItem: async (id: string, sk: string) => clone(store.cache.get(`${id}/${sk}`)) ?? null,
      putEnrichmentCacheItem: async (row: Row) => { store.cache.set(`${row.canonicalId}/${row.fieldGroup}`, clone(row)); },
    },
    taskDb: {},
    subscriberDb: {},
    scheduleDb: {
      getSchedulesByUserId: async (userId: string) => clone(store.schedules.filter((s) => s.userId === userId)),
      updateSchedule: async (scheduleId: string, updates: Row) => {
        Object.assign(store.schedules.find((s) => s.scheduleId === scheduleId) ?? {}, updates);
      },
    },
  };
}

export function settingsModule() {
  return {
    settingsService: {
      getSetting: async (name: string) => (store.settings.has(name) ? { settingValue: store.settings.get(name) } : null),
      setSetting: async (name: string, value: string) => { store.settings.set(name, value); },
    },
  };
}

export function connectionsDbModule() {
  const find = (url: string, accountId: string) => {
    const norm = (u: string) => u.trim().toLowerCase().replace(/\/?$/, '/');
    return store.connections.find((c) => c.accountId === accountId && norm(c.publicProfileUrl) === norm(url)) ?? null;
  };
  return {
    getConnectionByProfileUrlAndAccount: async (url: string, accountId: string) => find(url, accountId),
    getAllConnectionsByAccount: async (accountId: string) => store.connections.filter((c) => c.accountId === accountId),
    upsertConnections: async () => undefined,
    getLatestConnectedAt: async () => null,
    getFullSyncCompletedAt: async () => null,
    markFullSyncCompleted: async () => undefined,
    normalizeLinkedInUrl: jest.requireActual('../../utils/linkedInUrl').normalizeLinkedInUrl,
  };
}

export function sentInvitationsDbModule() {
  return {
    getAllSentInvitationsByAccount: async (accountId: string) =>
      clone(store.pendingInvitations.filter((i) => i.accountId === accountId)),
    getSentInvitationByProfileUrlAndAccount: async () => null,
    deleteSentInvitationByInvitationId: async () => undefined,
    countSentInvitationsByAccount: async () => 0,
  };
}

export function emailEventsDbModule() {
  return {
    emailEventsDb: {
      addLinkedInMessageEvent: async (event: Row) => { store.emailEvents.push(event); },
      getEventsByEmailDomain: async (emailDomain: string) => clone(store.emailEvents.filter((e) => e.emailDomain === emailDomain)),
    },
  };
}

export function connectionHealthModule() {
  return {
    clearDisconnectFlag: async () => undefined,
    recordUnipileAccountHealth: async () => undefined,
    getUnipileHealth: async () => null,
  };
}

export function secretsModule(actual: Row) {
  return { ...actual, getUnipileCredentials: async () => ({ dsn: UNIPILE_HOST, apiKey: 'test-placeholder-key' }) };
}

export function authModule(actual: Row) {
  return {
    ...actual,
    authenticateToken: (req: any, _res: any, next: any) => {
      req.user = { userId: String(req.headers['x-test-user']), isAdmin: req.headers['x-test-admin'] === '1' };
      if (req.headers['x-test-delegate']) {
        req.delegateInfo = { adminUserId: String(req.headers['x-test-delegate']), isDelegated: true };
      }
      next();
    },
  };
}
