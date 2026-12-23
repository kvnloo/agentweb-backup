/**
 * Tests for POST /api/crm/lists/:listId/leads/:leadId/send-linkedin-invite
 *
 * Focus: the account a LinkedIn connection invite is sent from must be a sender the
 * user actually configured. The route must NOT silently borrow a site-wide shared
 * Unipile account (resolveAccountId) — it resolves the caller-specified account, then
 * the list-assigned account, then the user's OWN connected account, else returns 400.
 *
 * Covers:
 *  - 401 when unauthenticated
 *  - 404 when list not found / not accessible
 *  - 404 when lead not found
 *  - 400 when lead has no LinkedIn URL
 *  - 400 when no LinkedIn sender is configured (no own account, no list account)
 *  - Does NOT fall back to the site-wide shared pool (resolveAccountId not called)
 *  - Uses the list-assigned account when present
 *  - Uses the caller-specified account when provided (highest precedence)
 *  - Happy path: invitation sent and linkedInInviteSentAt stamped
 */

// ─── Mocks ───────────────────────────────────────────────────────────────────

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../server', () => ({
  io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() },
  app: {},
}));

jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(),
  getTemplates: jest.fn(),
  getTemplate: jest.fn(),
  updateTemplate: jest.fn(),
  deleteTemplate: jest.fn(),
  publishTemplate: jest.fn(),
}));

const mockGetLeadListById = jest.fn();
const mockGetLeadById = jest.fn();
const mockUpdateLead = jest.fn();
const mockGetUserById = jest.fn();
const mockFindLeadByLinkedinInList = jest.fn();
const mockAddLeadEngagement = jest.fn();

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadListById: (...args: any[]) => mockGetLeadListById(...args),
    getLeadById: (...args: any[]) => mockGetLeadById(...args),
    updateLead: (...args: any[]) => mockUpdateLead(...args),
    getLeadsByListId: jest.fn().mockResolvedValue({ leads: [] }),
    // ENG-787: the route mirrors the invite into the CRM. Without these the mirror
    // throws and the route silently takes its timestamp-only fallback, so every
    // assertion below would pass even with the mirror broken.
    findLeadByLinkedinInList: (...args: any[]) => mockFindLeadByLinkedinInList(...args),
    addLeadEngagement: (...args: any[]) => mockAddLeadEngagement(...args),
  },
  taskDb: { getTaskById: jest.fn() },
  subscriberDb: { getAllTaskSubscribers: jest.fn() },
  userDb: { getUserById: (...args: any[]) => mockGetUserById(...args) },
}));

const mockUpsertSentInvitation = jest.fn();
jest.mock('../services/unipileSentInvitationsDb', () => ({
  upsertSentInvitation: (...args: any[]) => mockUpsertSentInvitation(...args),
}));

const mockNormalizeLinkedInUrl = jest.fn((u: string) => u.toLowerCase().replace(/\/?$/, '/'));
jest.mock('../services/unipileConnectionsDb', () => ({
  normalizeLinkedInUrl: (u: string) => mockNormalizeLinkedInUrl(u),
}));

const mockResolveAccountId = jest.fn();
const mockGetLinkedInProfile = jest.fn();
const mockResolveUserOwnedAccountId = jest.fn();
const mockSendInvitation = jest.fn();
const mockGetInviteCharLimitForAccount = jest.fn();

jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    resolveAccountId: (...args: any[]) => mockResolveAccountId(...args),
    resolveUserOwnedAccountId: (...args: any[]) => mockResolveUserOwnedAccountId(...args),
    getLinkedInProfile: (...args: any[]) => mockGetLinkedInProfile(...args),
    sendInvitation: (...args: any[]) => mockSendInvitation(...args),
    // ENG-126 breaker check — must be present or send-invite throws before pacing.
    isUnderInvitationCooldown: jest.fn(() => false),
    getInviteCharLimitForAccount: (...args: any[]) => mockGetInviteCharLimitForAccount(...args),
  },
}));

const mockResolveLinkedInAccountForWrite = jest.fn().mockResolvedValue({ ownerUserId: 'test-user-id' });
const mockPaceLinkedInWrite = jest.fn().mockResolvedValue({ refusal: null });
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: (...args: any[]) => mockResolveLinkedInAccountForWrite(...args),
  paceLinkedInWrite: (...args: any[]) => mockPaceLinkedInWrite(...args),
}));
const mockReserveWriteSlot = jest.fn().mockResolvedValue({ allowed: true });
jest.mock('../services/linkedInWritePacer', () => ({
  ...jest.requireActual('../services/linkedInWritePacer'),
  reserveWriteSlot: (...args: any[]) => mockReserveWriteSlot(...args),
}));

const mockCanDestructiveCrmList = jest.fn();
jest.mock('../services/crmAccessControl', () => {
  const actual = jest.requireActual('../services/crmAccessControl');
  return { ...actual, // Unset mock (undefined) defers to the real check; a test can grant editor access explicitly.
    canDestructiveCrmList: async (...args: any[]) => (await mockCanDestructiveCrmList(...args)) ?? actual.canDestructiveCrmList(...args) };
});
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn() }));
jest.mock('../services/settingsService', () => ({ settingsService: {} }));
jest.mock('../services/resendService', () => ({ resendService: {} }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: {} }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'test-user-id', email: 'test@example.com' };
    next();
  },
  AuthenticatedRequest: {},
}));

import router from '../routes/crm';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const findHandler = (routerObj: any, path: string, method: string) => {
  const layer = routerObj.stack.find(
    (r: any) => r.route?.path === path && r.route?.methods?.[method],
  );
  if (!layer?.route) return null;
  const handle = layer.route.stack[layer.route.stack.length - 1].handle;
  return (req: any, res: any) => handle(req, res, jest.fn());
};

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const OWNED_LIST = { listId: 'list-123', userId: 'test-user-id' };
const OWNED_LIST_WITH_ACCT = { listId: 'list-123', userId: 'test-user-id', linkedInAccountId: 'list-acct-9' };
const LEAD_WITH_LINKEDIN = {
  leadId: 'lead-456',
  firstName: 'John',
  lastName: 'Doe',
  linkedin: 'https://www.linkedin.com/in/john-doe',
};
const LEAD_WITHOUT_LINKEDIN = { leadId: 'lead-789', linkedin: '' };

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('POST /api/crm/lists/:listId/leads/:leadId/send-linkedin-invite', () => {
  const handler = findHandler(
    router,
    '/lists/:listId/leads/:leadId/send-linkedin-invite',
    'post',
  );

  beforeEach(() => {
    mockResolveLinkedInAccountForWrite.mockResolvedValue({ ownerUserId: 'test-user-id' });
    jest.clearAllMocks();
    // ENG-2840: the list owner holds the account assigned to the list.
    mockGetUserById.mockImplementation(async (userId: string) => (
      { userId, connected_accounts: [{ platform: 'unipile', account_id: 'list-acct-9', config: {} }] }
    ));
    mockGetLeadListById.mockResolvedValue(OWNED_LIST);
    mockGetLeadById.mockResolvedValue(LEAD_WITH_LINKEDIN);
    mockResolveUserOwnedAccountId.mockResolvedValue('user-own-acct');
    mockResolveAccountId.mockResolvedValue('site-wide-shared-acct');
    mockGetInviteCharLimitForAccount.mockResolvedValue(200);
    mockSendInvitation.mockResolvedValue({ ok: true });
    mockUpdateLead.mockResolvedValue(undefined);
    mockUpsertSentInvitation.mockResolvedValue(undefined);
    mockFindLeadByLinkedinInList.mockResolvedValue(null);
    mockAddLeadEngagement.mockResolvedValue(undefined);
  });

  it('route is registered', () => {
    expect(handler).toBeTruthy();
  });

  it('returns 401 when no user', async () => {
    const req: any = { user: undefined, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('returns 404 when list not found', async () => {
    mockGetLeadListById.mockResolvedValue(null);
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'nope', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('returns 404 when lead not found', async () => {
    mockGetLeadById.mockResolvedValue(null);
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('returns 400 when lead has no LinkedIn URL', async () => {
    mockGetLeadById.mockResolvedValue(LEAD_WITHOUT_LINKEDIN);
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-789' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  it('returns 400 when no LinkedIn sender is configured (no own account, no list account)', async () => {
    mockResolveUserOwnedAccountId.mockResolvedValue(null);
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  it('does NOT borrow a site-wide shared account when no sender is configured', async () => {
    mockResolveUserOwnedAccountId.mockResolvedValue(null);
    // resolveAccountId would return a site-wide shared account — the route must not call it.
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockResolveAccountId).not.toHaveBeenCalled();
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  it('uses the list-assigned account when present (not the user default)', async () => {
    mockGetLeadListById.mockResolvedValue(OWNED_LIST_WITH_ACCT);
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(mockSendInvitation).toHaveBeenCalledWith('list-acct-9', LEAD_WITH_LINKEDIN.linkedin, true, undefined, 200, { onNoteQuota: 'skip' });
    expect(mockResolveUserOwnedAccountId).not.toHaveBeenCalled();
  });

  it('uses the caller-specified account with highest precedence', async () => {
    mockGetLeadListById.mockResolvedValue(OWNED_LIST_WITH_ACCT);
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { accountId: 'caller-acct-1' },
    };
    const res = makeRes();
    await handler!(req, res);
    expect(mockSendInvitation).toHaveBeenCalledWith('caller-acct-1', LEAD_WITH_LINKEDIN.linkedin, true, undefined, 200, { onNoteQuota: 'skip' });
    expect(mockResolveUserOwnedAccountId).not.toHaveBeenCalled();
  });

  // ENG-2205 follow-up: a client-supplied accountId is untrusted. It used to be passed straight
  // to Unipile, so any authenticated user could send from any account id they could name —
  // including the site-wide pool account, whose id is disclosed in tool responses.
  it('checks a caller-specified account against the caller\'s own/org-shared accounts', async () => {
    mockGetLeadListById.mockResolvedValue(OWNED_LIST_WITH_ACCT);
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: { accountId: 'caller-acct-1' } } as any, res as any);
    expect(mockResolveLinkedInAccountForWrite).toHaveBeenCalledWith('test-user-id', 'caller-acct-1');
  });

  it.each([[423, 'outreach_paused'], [503, 'outreach_pause_unverified']] as const)('ENG-3401: refuses with %s (%s) and sends nothing while outreach is paused for the account', async (status, code) => {
    const pause = jest.requireMock('../services/outreachPause');
    pause.outreachPauseRefusal.mockResolvedValueOnce({ status, code, message: `pause ${code}` });
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(pause.outreachPauseRefusal).toHaveBeenLastCalledWith(['test-user-id', expect.any(String)]); // the caller and the list's owner
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ message: `pause ${code}`, code });
    expect(mockSendInvitation).not.toHaveBeenCalled();
    expect(mockPaceLinkedInWrite).not.toHaveBeenCalled();
  });

  it('refuses with 403 and sends nothing when the caller-specified account is not theirs', async () => {
    mockResolveLinkedInAccountForWrite.mockResolvedValue(null);
    mockGetLeadListById.mockResolvedValue(OWNED_LIST_WITH_ACCT);
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: { accountId: 'someone-elses-acct' } } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'linkedin_account_not_connected', message: expect.stringContaining('not connected to your user') }));
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  it('does not 403 an auto-resolved account the caller does not own; it is held to the hourly pacer instead (ENG-2529)', async () => {
    mockResolveLinkedInAccountForWrite.mockResolvedValue(null);
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(mockPaceLinkedInWrite).not.toHaveBeenCalled();
    expect(mockReserveWriteSlot).toHaveBeenCalled();
    expect(mockSendInvitation).toHaveBeenCalled();
  });

  it('applies the list owner\'s daily cap to an owner-assigned account when an editor sends (ENG-2529)', async () => {
    mockGetLeadListById.mockResolvedValue({ ...OWNED_LIST_WITH_ACCT, userId: 'list-owner-id' });
    mockCanDestructiveCrmList.mockImplementationOnce(async () => true); // org editor on a shared list
    mockResolveLinkedInAccountForWrite.mockImplementation(async (uid: string) => (uid === 'list-owner-id' ? { ownerUserId: 'list-owner-id' } : null));
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(mockResolveLinkedInAccountForWrite).toHaveBeenCalledWith('list-owner-id', 'list-acct-9');
    expect(mockPaceLinkedInWrite).toHaveBeenCalledWith('send-invite', { ownerUserId: 'list-owner-id' }, 'list-acct-9');
    expect(mockReserveWriteSlot).not.toHaveBeenCalled();
  });

  it('refuses with 429 and sends nothing when the daily cap is reached (ENG-2529)', async () => {
    mockResolveLinkedInAccountForWrite.mockResolvedValue({ ownerUserId: 'test-user-id' });
    mockPaceLinkedInWrite.mockResolvedValueOnce({ refusal: { success: false, message: 'LinkedIn daily volume limit reached', error: 'cap', gate: 'daily_volume' } });
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(mockPaceLinkedInWrite).toHaveBeenCalledWith('send-invite', expect.anything(), expect.any(String));
    expect(res.status).toHaveBeenCalledWith(429);
    expect(mockSendInvitation).not.toHaveBeenCalled();
  });

  it('falls back to the user own account when list has none assigned', async () => {
    const req: any = { user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} };
    const res = makeRes();
    await handler!(req, res);
    expect(mockResolveUserOwnedAccountId).toHaveBeenCalledWith('test-user-id');
    expect(mockSendInvitation).toHaveBeenCalledWith('user-own-acct', LEAD_WITH_LINKEDIN.linkedin, true, undefined, 200, { onNoteQuota: 'skip' });
  });

  it('sends the invite, stamps linkedInInviteSentAt, and returns success on happy path', async () => {
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { message: '  Hi John — nice work on X  ' },
    };
    const res = makeRes();
    await handler!(req, res);

    // note is trimmed; free-account limit (200) is passed through
    expect(mockSendInvitation).toHaveBeenCalledWith('user-own-acct', LEAD_WITH_LINKEDIN.linkedin, true, 'Hi John — nice work on X', 200, { onNoteQuota: 'skip' });
    expect(mockUpdateLead).toHaveBeenCalledWith('list-123', 'lead-456', expect.objectContaining({
      linkedInInviteSentAt: expect.any(String),
    }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('passes the Premium char limit (300) through to sendInvitation for a Premium account', async () => {
    mockGetInviteCharLimitForAccount.mockResolvedValue(300);
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { message: 'hello' },
    };
    const res = makeRes();
    await handler!(req, res);
    expect(mockGetInviteCharLimitForAccount).toHaveBeenCalledWith('test-user-id', 'user-own-acct');
    expect(mockSendInvitation).toHaveBeenCalledWith('user-own-acct', LEAD_WITH_LINKEDIN.linkedin, true, 'hello', 300, { onNoteQuota: 'skip' });
  });

  // ─── Note-quota hold / decision gate (ENG-213) ───────────────────────────────

  // ENG-2205: an unreachable Unipile (credential fetch / gateway) is a handled 503, not a 500 that
  // echoes an internal message — same as send-linkedin-message.
  it.each([
    ['credentials failure', new Error('Failed to fetch Unipile credentials from Secrets Manager')],
    ['gateway 502', new Error('<html><head><title>502 Bad Gateway</title></head></html>')],
  ])('returns 503 (no raw message, nothing recorded) on %s', async (_label, err) => {
    mockSendInvitation.mockRejectedValue(err);
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'linkedin_unavailable' }));
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toMatch(/Secrets Manager|Bad Gateway/);
    expect(mockUpdateLead).not.toHaveBeenCalled();
  });

  it('keeps a plain 500 for a non-infrastructure invite error', async () => {
    mockSendInvitation.mockRejectedValue(new Error('something unrelated broke'));
    const res = makeRes();
    await handler!({ user: { userId: 'test-user-id' }, params: { listId: 'list-123', leadId: 'lead-456' }, body: {} } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('holds (does not send) and returns a decision gate when the note quota is spent', async () => {
    const held: any = new Error('LinkedIn note quota reached — the personalized note could not be attached.');
    held.noteQuotaExceeded = true;
    mockSendInvitation.mockRejectedValue(held);
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { message: 'A deliberately personalised note' },
    };
    const res = makeRes();
    await handler!(req, res);

    // Default policy is 'skip' — the invite is HELD, not sent note-less.
    expect(mockSendInvitation).toHaveBeenCalledWith(
      'user-own-acct', LEAD_WITH_LINKEDIN.linkedin, true, 'A deliberately personalised note', 200, { onNoteQuota: 'skip' },
    );
    // Gate returned to the UI so it can ask "send without note / cancel".
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, noteQuotaExceeded: true }));
    // The lead is NOT marked invited and nothing is cached — nothing was sent.
    expect(mockUpdateLead).not.toHaveBeenCalled();
    expect(mockUpsertSentInvitation).not.toHaveBeenCalled();
  });

  it("sends note-less when the customer authorizes it via on_note_quota='send_without_note'", async () => {
    mockSendInvitation.mockResolvedValue({ note_dropped: true });
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { message: 'A personalised note', on_note_quota: 'send_without_note' },
    };
    const res = makeRes();
    await handler!(req, res);

    expect(mockSendInvitation).toHaveBeenCalledWith(
      'user-own-acct', LEAD_WITH_LINKEDIN.linkedin, true, 'A personalised note', 200, { onNoteQuota: 'send_without_note' },
    );
    // Sent (note dropped) — the lead is stamped and the response flags noteDropped.
    expect(mockUpdateLead).toHaveBeenCalledWith('list-123', 'lead-456', expect.objectContaining({
      linkedInInviteSentAt: expect.any(String),
    }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, noteDropped: true }));
    // The dropped note must NOT be cached as if it were delivered.
    expect(mockUpsertSentInvitation).toHaveBeenCalledWith(expect.objectContaining({ invitationText: '' }));
  });

  // ENG-787: the manual button must mirror into the CRM, not just stamp a timestamp.
  it('logs a linkedin.invite.sent engagement and marks the lead contacted', async () => {
    const req: any = {
      user: { userId: 'test-user-id' },
      params: { listId: 'list-123', leadId: 'lead-456' },
      body: { message: 'Hi John' },
    };
    const res = makeRes();
    await handler!(req, res);

    expect(mockAddLeadEngagement).toHaveBeenCalledWith('list-123', 'lead-456', expect.objectContaining({
      eventType: 'linkedin.invite.sent',
      eventData: expect.objectContaining({
        note: 'Hi John',
        linkedin: LEAD_WITH_LINKEDIN.linkedin,
      }),
    }), expect.anything());
    expect(mockUpdateLead).toHaveBeenCalledWith('list-123', 'lead-456', expect.objectContaining({
      status: 'contacted',
      linkedInInviteSentAt: expect.any(String),
    }));
  });
});

// ─── ENG-1026: identity cross-check before invite ────────────────────────────

describe('send-linkedin-invite identity cross-check (ENG-1026)', () => {
  const handler = findHandler(
    router,
    '/lists/:listId/leads/:leadId/send-linkedin-invite',
    'post',
  );

  const makeReq = () => ({
    user: { userId: 'test-user-id' },
    params: { listId: 'list-123', leadId: 'lead-456' },
    body: { message: 'Hi Florence!' },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetLeadListById.mockResolvedValue(OWNED_LIST);
    mockResolveUserOwnedAccountId.mockResolvedValue('user-own-acct');
    mockGetInviteCharLimitForAccount.mockResolvedValue(200);
    mockSendInvitation.mockResolvedValue({ ok: true });
    mockUpdateLead.mockResolvedValue(undefined);
    mockUpsertSentInvitation.mockResolvedValue(undefined);
    mockFindLeadByLinkedinInList.mockResolvedValue(null);
    mockAddLeadEngagement.mockResolvedValue(undefined);
  });

  it('refuses with 409 linkedin_identity_mismatch when the live profile belongs to someone else', async () => {
    mockGetLeadById.mockResolvedValue({
      leadId: 'lead-456',
      firstName: 'Florence',
      lastName: 'Su',
      company: 'Vivian Health',
      linkedin: 'https://www.linkedin.com/in/florencesu',
    });
    mockGetLinkedInProfile.mockResolvedValue({
      first_name: 'Florence',
      last_name: 'Su',
      headline: 'Technical Program Manager at Snowflake',
      work_experience: [{ position: 'TPM', company: 'Snowflake', current: true }],
    });

    const res = makeRes();
    await handler!(makeReq() as any, res as any);

    expect(mockSendInvitation).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'linkedin_identity_mismatch',
      details: expect.objectContaining({ leadCompany: 'Vivian Health' }),
    }));
  });

  it('sends and stamps verified identity on a successful cross-check', async () => {
    mockGetLeadById.mockResolvedValue({
      leadId: 'lead-456',
      firstName: 'Florence',
      lastName: 'Su',
      company: 'Vivian Health',
      linkedin: 'https://www.linkedin.com/in/florencesu',
    });
    mockGetLinkedInProfile.mockResolvedValue({
      first_name: 'Florence',
      last_name: 'Su',
      work_experience: [{ position: 'VP Performance Marketing', company: 'Vivian Health', current: true }],
    });

    const res = makeRes();
    await handler!(makeReq() as any, res as any);

    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
    expect(mockUpdateLead).toHaveBeenCalledWith('list-123', 'lead-456', expect.objectContaining({
      linkedinIdentityVerifiedAt: expect.any(String),
      linkedinIdentityVerifiedUrl: expect.stringContaining('/in/florencesu'),
    }));
  });

  it('skips the re-fetch for a previously verified lead with the same URL', async () => {
    mockGetLeadById.mockResolvedValue({
      leadId: 'lead-456',
      firstName: 'Florence',
      lastName: 'Su',
      company: 'Vivian Health',
      linkedin: 'https://www.linkedin.com/in/florencesu',
      linkedinIdentityVerifiedAt: '2026-08-01T00:00:00.000Z',
      linkedinIdentityVerifiedUrl: 'https://www.linkedin.com/in/florencesu',
    });

    const res = makeRes();
    await handler!(makeReq() as any, res as any);

    expect(mockGetLinkedInProfile).not.toHaveBeenCalled();
    expect(mockSendInvitation).toHaveBeenCalledTimes(1);
  });
});
