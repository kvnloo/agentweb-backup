// ENG-787: a sent LinkedIn invitation must be mirrored back into the CRM lead list.
// These tests pin the reconciliation core (find-or-create the lead, mark it
// 'contacted', stamp linkedInInviteSentAt, append a linkedin.invite.sent engagement)
// independent of the LLM/outreach caller.

const getLeadById = jest.fn();
const findLeadByLinkedinInList = jest.fn();
const createLead = jest.fn();
const updateLead = jest.fn();
const addLeadEngagement = jest.fn();

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadById: (...a: any[]) => getLeadById(...a),
    findLeadByLinkedinInList: (...a: any[]) => findLeadByLinkedinInList(...a),
    createLead: (...a: any[]) => createLead(...a),
    updateLead: (...a: any[]) => updateLead(...a),
    addLeadEngagement: (...a: any[]) => addLeadEngagement(...a),
  },
}));

import { mirrorLinkedInInviteToCrm, recordInviteWithdrawnInCrm, INVITE_WITHDRAWN_EVENT } from '../services/linkedInInviteCrmMirror';

const LIST = 'list_1782945941846_b0ptvsguv';

describe('mirrorLinkedInInviteToCrm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findLeadByLinkedinInList.mockResolvedValue(null);
    createLead.mockResolvedValue({ leadId: 'lead_new_1' });
    updateLead.mockResolvedValue({});
    addLeadEngagement.mockResolvedValue({});
    getLeadById.mockResolvedValue(null);
  });

  // ---- FAIL / no-op cases ----

  it('returns null and writes nothing when the LinkedIn URL is missing/blank', async () => {
    expect(await mirrorLinkedInInviteToCrm({ listId: LIST, linkedinUrl: '' })).toBeNull();
    expect(await mirrorLinkedInInviteToCrm({ listId: LIST, linkedinUrl: '   ' })).toBeNull();
    expect(createLead).not.toHaveBeenCalled();
    expect(addLeadEngagement).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
  });

  it('returns null when the URL is not a personal /in/ profile (company page)', async () => {
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/company/acme',
    });
    expect(res).toBeNull();
    expect(createLead).not.toHaveBeenCalled();
  });

  it('returns null when listId is missing', async () => {
    const res = await mirrorLinkedInInviteToCrm({
      listId: '',
      linkedinUrl: 'https://www.linkedin.com/in/jane-doe',
    });
    expect(res).toBeNull();
    expect(createLead).not.toHaveBeenCalled();
  });

  // ---- dry-run (preview counts, no writes) ----

  it('dryRun reports created=true for an absent invitee without writing', async () => {
    findLeadByLinkedinInList.mockResolvedValue(null);
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/new-person',
      dryRun: true,
    });
    expect(res).toEqual({ leadId: '', listId: LIST, created: true, engagementLogged: true });
    expect(createLead).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    expect(addLeadEngagement).not.toHaveBeenCalled();
  });

  it('dryRun reports created=false with the existing leadId for a matched invitee, no writes', async () => {
    findLeadByLinkedinInList.mockResolvedValue({ leadId: 'lead_existing', listId: LIST, status: 'new' });
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/existing',
      dryRun: true,
    });
    expect(res).toEqual({ leadId: 'lead_existing', listId: LIST, created: false, engagementLogged: true });
    expect(createLead).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    expect(addLeadEngagement).not.toHaveBeenCalled();
  });

  it('dryRun reports engagementLogged=false when the invitation is already recorded', async () => {
    findLeadByLinkedinInList.mockResolvedValue({
      leadId: 'lead_existing',
      listId: LIST,
      status: 'contacted',
      engagements: [{
        eventType: 'linkedin.invite.sent',
        createdAt: '2026-07-20T00:00:00.000Z',
        eventData: { accountId: 'acct_1', linkedin: 'https://www.linkedin.com/in/existing' },
      }],
    });
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/existing',
      accountId: 'acct_1',
      sentAt: '2026-07-20T00:00:00.000Z',
      dryRun: true,
    });
    expect(res).toEqual({ leadId: 'lead_existing', listId: LIST, created: false, engagementLogged: false });
    expect(addLeadEngagement).not.toHaveBeenCalled();
  });

  // ---- create path (invitee not yet in CRM — the reporter's disjoint set) ----

  it('creates a contacted lead + engagement when the invitee is not in the list', async () => {
    const res = await mirrorLinkedInInviteToCrm({
      userId: 'user_1',
      listId: LIST,
      linkedinUrl: 'https://linkedin.com/in/David-Yao/?miniProfileUrn=x',
      firstName: 'David',
      lastName: 'Yao',
      company: 'Acme',
      note: 'David, saw your work...',
      accountId: 'tMgX8uZJTZWTG_mFY1aI2A',
    });

    expect(res).toEqual({ leadId: 'lead_new_1', listId: LIST, created: true, engagementLogged: true });
    // normalized (lowercased, query/trailing-slash stripped, www-canonical), created
    // under a DETERMINISTIC url-derived leadId with a fail-if-exists guard so two
    // concurrent mirrors of one invitee cannot spawn duplicate leads (ENG-787).
    expect(createLead).toHaveBeenCalledWith(LIST, expect.objectContaining({
      linkedin: 'https://www.linkedin.com/in/david-yao',
      firstName: 'David',
      lastName: 'Yao',
      company: 'Acme',
      status: 'contacted',
      userId: 'user_1',
      leadId: expect.stringMatching(/^lead_li_[0-9a-f]+$/),
      failIfExists: true,
    }), 'linkedin');
    // Engagement appended through the unified CAS path (4th opts arg present).
    expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.objectContaining({
      eventType: 'linkedin.invite.sent',
      eventData: expect.objectContaining({
        note: 'David, saw your work...',
        accountId: 'tMgX8uZJTZWTG_mFY1aI2A',
        linkedin: 'https://www.linkedin.com/in/david-yao',
      }),
    }), expect.anything());
    // stamps the invite timestamp
    expect(updateLead).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.objectContaining({
      linkedInInviteSentAt: expect.any(String),
    }));
  });

  it('scopes the lookup to the target list so a same-URL lead elsewhere is never reused', async () => {
    // findLeadByLinkedinInList filters on listId server-side, so a foreign-list lead
    // can never come back — the invitee is created in THIS list instead.
    findLeadByLinkedinInList.mockResolvedValue(null);
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/david-yao',
    });
    expect(findLeadByLinkedinInList).toHaveBeenCalledWith(LIST, 'https://www.linkedin.com/in/david-yao');
    expect(res?.created).toBe(true);
    expect(createLead).toHaveBeenCalledTimes(1);
  });

  // ---- update path (invitee already a lead) ----

  it('marks an existing uncontacted lead as contacted and logs the invite', async () => {
    findLeadByLinkedinInList.mockResolvedValue({
      leadId: 'lead_existing', listId: LIST, status: 'new', updatedAt: '2026-07-31T10:00:00.000Z',
    });
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/david-yao',
    });
    expect(res).toEqual({ leadId: 'lead_existing', listId: LIST, created: false, engagementLogged: true });
    expect(createLead).not.toHaveBeenCalled();
    expect(updateLead).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
      status: 'contacted',
      linkedInInviteSentAt: expect.any(String),
    }));
    expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
      eventType: 'linkedin.invite.sent',
    }), expect.objectContaining({ expectedUpdatedAt: expect.any(String) }));
  });

  it('ENG-3261: from a sequence\'s own step (advanceStatus false) the status stays as it is; the invite is still stamped and logged', async () => {
    findLeadByLinkedinInList.mockResolvedValue({
      leadId: 'lead_existing', listId: LIST, status: 'new', updatedAt: '2026-07-31T10:00:00.000Z',
    });
    await mirrorLinkedInInviteToCrm({ listId: LIST, linkedinUrl: 'https://www.linkedin.com/in/david-yao', advanceStatus: false });
    const call = updateLead.mock.calls[0];
    expect(call[2]).not.toHaveProperty('status');
    expect(call[2]).toHaveProperty('linkedInInviteSentAt');
    expect(addLeadEngagement).toHaveBeenCalled();
  });

  it('never regresses a lead already further along the funnel', async () => {
    findLeadByLinkedinInList.mockResolvedValue({ leadId: 'lead_hot', listId: LIST, status: 'meeting_booked' });
    await mirrorLinkedInInviteToCrm({
      listId: LIST,
      linkedinUrl: 'https://www.linkedin.com/in/david-yao',
    });
    const call = updateLead.mock.calls[0];
    expect(call[2]).not.toHaveProperty('status');
    expect(call[2]).toHaveProperty('linkedInInviteSentAt');
    expect(addLeadEngagement).toHaveBeenCalled();
  });

  it('uses the known leadId when the caller already has one (manual CRM button)', async () => {
    getLeadById.mockResolvedValue({
      leadId: 'lead_known', listId: LIST, status: '',
      linkedin: 'https://www.linkedin.com/in/jane-doe',
      updatedAt: '2026-07-31T10:00:00.000Z',
    });
    const res = await mirrorLinkedInInviteToCrm({
      listId: LIST,
      leadId: 'lead_known',
      linkedinUrl: 'https://www.linkedin.com/in/jane-doe',
      sentAt: '2026-07-31T00:00:00.000Z',
    });
    expect(res).toEqual({ leadId: 'lead_known', listId: LIST, created: false, engagementLogged: true });
    expect(findLeadByLinkedinInList).not.toHaveBeenCalled();
    expect(createLead).not.toHaveBeenCalled();
    expect(updateLead).toHaveBeenCalledWith(LIST, 'lead_known', {
      status: 'contacted',
      linkedInInviteSentAt: '2026-07-31T00:00:00.000Z',
    });
    expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_known', expect.objectContaining({
      eventType: 'linkedin.invite.sent',
      createdAt: '2026-07-31T00:00:00.000Z',
    }), expect.objectContaining({ expectedUpdatedAt: expect.any(String) }));
  });

  // ---- eventType (ENG-1595): mirroring an ACCEPTED inbound connection, not just a
  // SENT invitation, through the same function ----

  describe('eventType — accepted vs sent (ENG-1595)', () => {
    it('defaults to linkedin.invite.sent when eventType is omitted', async () => {
      await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
      });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.objectContaining({
        eventType: 'linkedin.invite.sent',
      }), expect.anything());
    });

    it('stamps linkedInInviteSentAt (never linkedInInviteAcceptedAt) for a SENT mirror', async () => {
      await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        sentAt: '2026-08-01T00:00:00.000Z',
      });
      const call = updateLead.mock.calls[0];
      expect(call[2]).toHaveProperty('linkedInInviteSentAt', '2026-08-01T00:00:00.000Z');
      expect(call[2]).not.toHaveProperty('linkedInInviteAcceptedAt');
    });

    it('stamps linkedInInviteAcceptedAt (never linkedInInviteSentAt) for an ACCEPTED mirror — an accepted inbound connection must never be recorded as an outbound send', async () => {
      await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        eventType: 'linkedin.invite.accepted',
        sentAt: '2026-08-01T00:00:00.000Z',
      });
      const call = updateLead.mock.calls[0];
      expect(call[2]).toHaveProperty('linkedInInviteAcceptedAt', '2026-08-01T00:00:00.000Z');
      expect(call[2]).not.toHaveProperty('linkedInInviteSentAt');
    });

    it('does not overwrite an existing linkedInInviteSentAt when mirroring a later ACCEPTED event for the same lead', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing',
        listId: LIST,
        status: 'contacted',
        linkedInInviteSentAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      });
      await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        eventType: 'linkedin.invite.accepted',
      });
      const call = updateLead.mock.calls[0];
      // The update only ever SETS the accepted field — it never touches
      // linkedInInviteSentAt, so a real prior outbound timestamp survives.
      expect(call[2]).not.toHaveProperty('linkedInInviteSentAt');
      expect(call[2]).toHaveProperty('linkedInInviteAcceptedAt');
    });

    it('logs linkedin.invite.accepted when the caller mirrors an accepted inbound connection', async () => {
      await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        eventType: 'linkedin.invite.accepted',
      });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.objectContaining({
        eventType: 'linkedin.invite.accepted',
      }), expect.anything());
    });

    it('a prior SENT engagement does not suppress a fresh ACCEPTED mirror for the same person/account', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing',
        listId: LIST,
        status: 'contacted',
        updatedAt: '2026-08-01T00:00:00.000Z',
        engagements: [{
          eventType: 'linkedin.invite.sent',
          createdAt: '2026-07-20T00:00:00.000Z',
          eventData: { accountId: 'acct_1', linkedin: 'https://www.linkedin.com/in/david-yao' },
        }],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        accountId: 'acct_1',
        eventType: 'linkedin.invite.accepted',
      });
      // Different event types are different real-world events — both get recorded,
      // not just the first one seen.
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
        eventType: 'linkedin.invite.accepted',
      }), expect.anything());
    });

    it('a prior ACCEPTED engagement does not suppress a fresh SENT mirror for the same person/account', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing',
        listId: LIST,
        status: 'contacted',
        updatedAt: '2026-08-01T00:00:00.000Z',
        engagements: [{
          eventType: 'linkedin.invite.accepted',
          createdAt: '2026-07-20T00:00:00.000Z',
          eventData: { accountId: 'acct_1', linkedin: 'https://www.linkedin.com/in/david-yao' },
        }],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        accountId: 'acct_1',
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
        eventType: 'linkedin.invite.sent',
      }), expect.anything());
    });

    it('is still idempotent within the SAME eventType — re-mirroring an already-recorded accept is skipped', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing',
        listId: LIST,
        status: 'contacted',
        engagements: [{
          eventType: 'linkedin.invite.accepted',
          createdAt: '2026-07-20T00:00:00.000Z',
          eventData: { accountId: 'acct_1', linkedin: 'https://www.linkedin.com/in/david-yao', invitationId: 'inv_1' },
        }],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST,
        linkedinUrl: 'https://www.linkedin.com/in/david-yao',
        accountId: 'acct_1',
        eventType: 'linkedin.invite.accepted',
        invitationId: 'inv_1',
      });
      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).not.toHaveBeenCalled();
    });
  });

  // ---- caller-supplied leadId must match the invitee (Greptile P1) ----

  describe('leadId identity', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';

    it('ignores a leadId whose lead is a DIFFERENT person and resolves by URL', async () => {
      // On the outreach path lead_id and profile_url are independent LLM-supplied
      // values; a stale lead_id would otherwise mark the wrong lead contacted and
      // attach this invitee's engagement to them.
      getLeadById.mockResolvedValue({
        leadId: 'lead_someone_else', listId: LIST, status: 'new',
        linkedin: 'https://www.linkedin.com/in/someone-else',
      });
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_real', listId: LIST, status: 'new', linkedin: PROFILE,
      });

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_someone_else', linkedinUrl: PROFILE,
      });

      expect(res?.leadId).toBe('lead_real');
      expect(updateLead).not.toHaveBeenCalledWith(LIST, 'lead_someone_else', expect.anything());
      expect(addLeadEngagement).not.toHaveBeenCalledWith(LIST, 'lead_someone_else', expect.anything());
    });

    it('creates the invitee when the mismatched leadId is the only candidate', async () => {
      getLeadById.mockResolvedValue({
        leadId: 'lead_someone_else', listId: LIST, status: 'won',
        linkedin: 'https://www.linkedin.com/in/someone-else',
      });
      findLeadByLinkedinInList.mockResolvedValue(null);

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_someone_else', linkedinUrl: PROFILE,
      });

      expect(res).toEqual({ leadId: 'lead_new_1', listId: LIST, created: true, engagementLogged: true });
      expect(createLead).toHaveBeenCalledWith(LIST, expect.objectContaining({ linkedin: PROFILE }), 'linkedin');
    });

    it('accepts a leadId whose URL matches only after canonicalization', async () => {
      getLeadById.mockResolvedValue({
        leadId: 'lead_known', listId: LIST, status: 'new',
        linkedin: 'http://linkedin.com/in/David-Yao/',
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_known', linkedinUrl: PROFILE,
      });
      expect(res?.leadId).toBe('lead_known');
      expect(createLead).not.toHaveBeenCalled();
    });

    it('does not trust a leadId on a lead with no stored LinkedIn URL', async () => {
      getLeadById.mockResolvedValue({ leadId: 'lead_no_url', listId: LIST, status: 'new' });
      findLeadByLinkedinInList.mockResolvedValue(null);
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_no_url', linkedinUrl: PROFILE,
      });
      expect(res?.created).toBe(true);
      expect(findLeadByLinkedinInList).toHaveBeenCalledWith(LIST, PROFILE);
    });
  });

  // ---- engagement idempotency (ENG-787: re-mirroring must not duplicate) ----

  describe('engagement idempotency', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';
    const SENT_AT = '2026-07-20T09:15:00.000Z';
    const recordedInvite = {
      eventType: 'linkedin.invite.sent',
      createdAt: SENT_AT,
      eventData: { note: 'hi', accountId: 'acct_1', linkedin: PROFILE },
    };

    it('does not append a second engagement when re-mirroring the same pending invitation', async () => {
      // The send-time dedup guard re-runs the mirror on EVERY outreach run for an
      // invite that is still pending; without this guard the lead would collect one
      // duplicate engagement per run.
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing', listId: LIST, status: 'contacted', engagements: [recordedInvite],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', sentAt: SENT_AT,
      });
      expect(res).toEqual({ leadId: 'lead_existing', listId: LIST, created: false, engagementLogged: false });
      expect(addLeadEngagement).not.toHaveBeenCalled();
      // the timestamp is still refreshed — only the duplicate event is suppressed
      expect(updateLead).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
        linkedInInviteSentAt: SENT_AT,
      }));
    });

    it('does not append when only the timestamp differs — one invitation carries several', async () => {
      // The fresh send stamps locally, the sync cron then overwrites the cache row with
      // Unipile's parsed_datetime, and the reconciliation reads that. Keying identity on
      // the timestamp would log the SAME invitation once per source (Greptile P1).
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing', listId: LIST, status: 'contacted', engagements: [recordedInvite],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1',
        sentAt: '2026-09-01T12:00:00.000Z',
      });
      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).not.toHaveBeenCalled();
    });

    it('appends when the same invitee is invited from a DIFFERENT sending account', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing', listId: LIST, status: 'contacted', engagements: [recordedInvite],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_2', sentAt: SENT_AT,
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledTimes(1);
    });

    it('is unaffected by unrelated engagements already on the lead', async () => {
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing',
        listId: LIST,
        status: 'contacted',
        engagements: [
          { eventType: 'email.opened', createdAt: SENT_AT, eventData: {} },
          { eventType: 'linkedin.message.sent', createdAt: SENT_AT, eventData: { linkedin: PROFILE, accountId: 'acct_1' } },
        ],
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', sentAt: SENT_AT,
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledTimes(1);
    });

    it('always logs on the create path — a brand-new lead has no prior engagement', async () => {
      findLeadByLinkedinInList.mockResolvedValue(null);
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', sentAt: SENT_AT,
      });
      expect(res).toEqual({ leadId: 'lead_new_1', listId: LIST, created: true, engagementLogged: true });
      expect(addLeadEngagement).toHaveBeenCalledTimes(1);
    });
  });
  // ---- invitation identity: same invite vs genuine re-invite ----

  describe('invitationId identity', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';
    const leadWith = (invitationId?: string) => ({
      leadId: 'lead_existing', listId: LIST, status: 'contacted', linkedin: PROFILE,
      updatedAt: '2026-07-31T10:00:00.000Z',
      engagements: [{
        eventType: 'linkedin.invite.sent',
        createdAt: '2026-07-01T00:00:00.000Z',
        eventData: { accountId: 'acct_1', linkedin: PROFILE, ...(invitationId ? { invitationId } : {}) },
      }],
    });

    it('records the invitation id so later passes can identify it', async () => {
      findLeadByLinkedinInList.mockResolvedValue(null);
      await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.objectContaining({
        eventData: expect.objectContaining({ invitationId: 'inv_1' }),
      }), expect.anything());
    });

    it('skips the append when the same invitation id is already recorded', async () => {
      findLeadByLinkedinInList.mockResolvedValue(leadWith('inv_1'));
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
        sentAt: '2026-09-09T00:00:00.000Z',
      });
      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).not.toHaveBeenCalled();
    });

    it('records a genuine re-invite — a different invitation id is a different invitation', async () => {
      findLeadByLinkedinInList.mockResolvedValue(leadWith('inv_1'));
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_2',
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
        eventData: expect.objectContaining({ invitationId: 'inv_2' }),
      }), expect.objectContaining({ expectedUpdatedAt: expect.any(String) }));
    });

    it('records an incoming invite id even when only an id-less legacy row exists — a real re-invite is never masked', async () => {
      findLeadByLinkedinInList.mockResolvedValue(leadWith(undefined));
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.objectContaining({
        eventData: expect.objectContaining({ invitationId: 'inv_1' }),
      }), expect.objectContaining({ expectedUpdatedAt: expect.any(String) }));
    });

    it('skips when neither the incoming invite nor the recorded event carries an id', async () => {
      findLeadByLinkedinInList.mockResolvedValue(leadWith(undefined));
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1',
      });
      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).not.toHaveBeenCalled();
    });
  });

  // ENG-3261: a sequence's request carries its claim's key, whoever records it (the server that sent it, with Unipile's id, or one that found its
  // claim after the answer was lost, without it). One key is one request.
  describe('requestKey identity (ENG-3261)', () => {
    const PROFILE = 'https://www.linkedin.com/in/ada-lovelace';
    const leadWith = (eventData: Record<string, unknown>) => ({
      leadId: 'lead_1', listId: LIST, status: 'new', linkedin: PROFILE, linkedInInviteSentAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:00:00.000Z',
      engagements: [{ eventType: 'linkedin.invite.sent', createdAt: '2026-12-20T10:00:00.000Z', eventData: { accountId: 'acct_1', linkedin: PROFILE, ...eventData } }],
    });
    const record = (over: Record<string, unknown> = {}) => mirrorLinkedInInviteToCrm({
      listId: LIST, leadId: 'lead_1', linkedinUrl: PROFILE, accountId: 'acct_1', sentAt: '2026-12-20T10:11:00.000Z', advanceStatus: false, requestKey: 'claim-1', ...over,
    });

    it('reads the contact consistently and keeps the key on the record', async () => {
      getLeadById.mockResolvedValue({ leadId: 'lead_1', listId: LIST, linkedin: PROFILE, updatedAt: 'u0' });
      updateLead.mockResolvedValue({ updatedAt: 'u1' });
      expect(await record({ invitationId: 'inv_1' })).toMatchObject({ engagementLogged: true });
      expect(getLeadById).toHaveBeenCalledWith(LIST, 'lead_1', { consistentRead: true });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_1', expect.objectContaining({
        eventData: expect.objectContaining({ invitationId: 'inv_1', requestKey: 'claim-1' }),
      }), { expectedUpdatedAt: 'u1' });
    });

    it.each([
      ['recorded without the id first, then with it', { invitationId: '', requestKey: 'claim-1' }, 'inv_1'],
      ['recorded with the id first, then without it', { invitationId: 'inv_1', requestKey: 'claim-1' }, ''],
    ])('the same request %s: nothing is written, neither a second record nor its sent date', async (_n, recorded, invitationId) => {
      getLeadById.mockResolvedValue(leadWith(recorded));
      expect(await record({ invitationId })).toMatchObject({ engagementLogged: false });
      expect(updateLead).not.toHaveBeenCalled();
      expect(addLeadEngagement).not.toHaveBeenCalled();
    });

    it('a lost race to the same request: the loser re-reads, finds it and does not append', async () => {
      getLeadById
        .mockResolvedValueOnce({ leadId: 'lead_1', listId: LIST, linkedin: PROFILE, updatedAt: 'u0' })
        .mockResolvedValueOnce(leadWith({ invitationId: '', requestKey: 'claim-1' }));
      updateLead.mockResolvedValue({ updatedAt: 'u1' });
      addLeadEngagement.mockRejectedValueOnce(Object.assign(new Error('changed'), { preconditionFailed: true }));
      expect(await record({ invitationId: 'inv_1' })).toMatchObject({ engagementLogged: false });
      expect(addLeadEngagement).toHaveBeenCalledTimes(1);
    });

    it.each(['', 'inv_2'])('a new request (another key) after one withdrawn is recorded, with or without its id (%p)', async (invitationId) => {
      getLeadById.mockResolvedValue(leadWith({ invitationId: 'inv_1', requestKey: 'claim-0' }));
      updateLead.mockResolvedValue({ updatedAt: 'u1' });
      expect(await record({ invitationId })).toMatchObject({ engagementLogged: true });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_1', expect.objectContaining({
        eventData: expect.objectContaining({ invitationId, requestKey: 'claim-1' }),
      }), expect.anything());
    });

    it('a record with no key (another path) counts as before: an id-less request is taken for it, one with a new id is not', async () => {
      getLeadById.mockResolvedValue(leadWith({ invitationId: 'inv_1' }));
      updateLead.mockResolvedValue({ updatedAt: 'u1' });
      expect(await record({ invitationId: '' })).toMatchObject({ engagementLogged: false });
      expect(addLeadEngagement).not.toHaveBeenCalled();
      expect(await record({ invitationId: 'inv_2' })).toMatchObject({ engagementLogged: true });
    });

    it('without a key every caller is unchanged: a plain read, and no key on the record', async () => {
      getLeadById.mockResolvedValue({ leadId: 'lead_1', listId: LIST, linkedin: PROFILE, updatedAt: 'u0' });
      updateLead.mockResolvedValue({ updatedAt: 'u1' });
      await record({ requestKey: undefined, invitationId: 'inv_1' });
      expect(getLeadById).toHaveBeenCalledWith(LIST, 'lead_1');
      expect(addLeadEngagement.mock.calls[0][2].eventData).not.toHaveProperty('requestKey');
    });
  });

  // ---- cross-list resolution: one account can drive several lists ----

  describe('searchListIds', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';
    const OTHER = 'list_other';

    it('mirrors onto an existing lead in another of the owner lists instead of duplicating', async () => {
      findLeadByLinkedinInList.mockImplementation(async (listId: string) =>
        listId === OTHER ? { leadId: 'lead_elsewhere', listId: OTHER, status: 'new', linkedin: PROFILE } : null,
      );

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', searchListIds: [OTHER],
      });

      expect(res).toEqual({ leadId: 'lead_elsewhere', listId: OTHER, created: false, engagementLogged: true });
      expect(createLead).not.toHaveBeenCalled();
      // Every write lands on the list the lead actually lives in.
      expect(updateLead).toHaveBeenCalledWith(OTHER, 'lead_elsewhere', expect.anything());
      expect(addLeadEngagement).toHaveBeenCalledWith(OTHER, 'lead_elsewhere', expect.anything(), expect.anything());
    });

    it('creates in the target list when no other list has the invitee', async () => {
      findLeadByLinkedinInList.mockResolvedValue(null);
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, searchListIds: [OTHER],
      });
      expect(res?.listId).toBe(LIST);
      expect(createLead).toHaveBeenCalledWith(LIST, expect.anything(), 'linkedin');
    });

    it('bounds the cross-list search so a huge account cannot fan out', async () => {
      findLeadByLinkedinInList.mockResolvedValue(null);
      const many = Array.from({ length: 60 }, (_, i) => `list_${i}`);
      await mirrorLinkedInInviteToCrm({ listId: LIST, linkedinUrl: PROFILE, searchListIds: many });
      // 1 target-list lookup + at most 25 cross-list lookups.
      expect(findLeadByLinkedinInList).toHaveBeenCalledTimes(26);
    });
  });

  // ---- a URL-less leadId is never trusted (Greptile: namesake mutation) ----

  describe('URL-less leadId', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';

    it('does not accept a URL-less lead even when both names match', async () => {
      // Names are not identity — namesakes exist — and accepting one would also
      // stamp the invitee's URL onto that lead, making a wrong guess permanent.
      getLeadById.mockResolvedValue({
        leadId: 'lead_no_url', listId: LIST, status: 'new', firstName: 'David', lastName: 'Yao',
      });
      findLeadByLinkedinInList.mockResolvedValue(null);

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_no_url', linkedinUrl: PROFILE, firstName: 'David', lastName: 'Yao',
      });

      expect(res?.created).toBe(true);
      expect(updateLead).not.toHaveBeenCalledWith(LIST, 'lead_no_url', expect.anything());
      expect(addLeadEngagement).not.toHaveBeenCalledWith(LIST, 'lead_no_url', expect.anything());
    });

    it('never writes a linkedin URL onto a lead it did not match on URL', async () => {
      getLeadById.mockResolvedValue({
        leadId: 'lead_no_url', listId: LIST, status: 'new', firstName: 'David', lastName: 'Yao',
      });
      findLeadByLinkedinInList.mockResolvedValue(null);
      await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_no_url', linkedinUrl: PROFILE, firstName: 'David', lastName: 'Yao',
      });
      for (const call of updateLead.mock.calls) {
        expect(call[2]).not.toHaveProperty('linkedin');
      }
    });

    it('still accepts a leadId whose URL matches only after canonicalization', async () => {
      getLeadById.mockResolvedValue({
        leadId: 'lead_known', listId: LIST, status: 'new', linkedin: 'http://linkedin.com/in/David-Yao/',
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, leadId: 'lead_known', linkedinUrl: PROFILE,
      });
      expect(res?.leadId).toBe('lead_known');
      expect(createLead).not.toHaveBeenCalled();
    });
  });

  // ---- concurrent mirrors must not both append (Greptile: check/append race) ----

  describe('concurrent append guard', () => {
    const PROFILE = 'https://www.linkedin.com/in/david-yao';
    const lead = (engagements: any[] = []) => ({
      leadId: 'lead_existing', listId: LIST, status: 'contacted', linkedin: PROFILE,
      updatedAt: '2026-07-31T10:00:00.000Z', engagements,
    });
    const recorded = {
      eventType: 'linkedin.invite.sent',
      createdAt: '2026-07-31T09:00:00.000Z',
      eventData: { accountId: 'acct_1', linkedin: PROFILE, invitationId: 'inv_1' },
    };

    it('guards the append on the lead being unchanged since the check', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });
      expect(addLeadEngagement).toHaveBeenCalledWith(
        LIST, 'lead_existing', expect.anything(),
        { expectedUpdatedAt: '2026-07-31T10:00:00.000Z' },
      );
    });

    it('CASes against the freshly stamped updatedAt for a legacy lead that loaded without one', async () => {
      // A pre-existing lead from before updatedAt was stamped: the loaded snapshot
      // has no updatedAt, but updateLead (ALL_NEW) returns the value it just set.
      // The append must guard on that fresh value, not fall to the unguarded path
      // where two concurrent mirrors would both double-log the same invitation
      // (ENG-787 Greptile P1).
      const legacy = { leadId: 'lead_existing', listId: LIST, status: 'contacted', linkedin: PROFILE, engagements: [] };
      findLeadByLinkedinInList.mockResolvedValue(legacy);
      updateLead.mockResolvedValueOnce({ ...legacy, updatedAt: '2026-08-03T00:00:00.000Z' });

      await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(addLeadEngagement).toHaveBeenCalledWith(
        LIST, 'lead_existing', expect.anything(),
        { expectedUpdatedAt: '2026-08-03T00:00:00.000Z' },
      );
    });

    it('skips when the racing writer already recorded this invitation', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      const raced: any = new Error('precondition failed');
      raced.preconditionFailed = true;
      addLeadEngagement.mockRejectedValueOnce(raced);
      // Re-read shows the winner's engagement.
      getLeadById.mockResolvedValue(lead([recorded]));

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).toHaveBeenCalledTimes(1);
    });

    it('retries against the fresh snapshot when the race was an unrelated write', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      const raced: any = new Error('precondition failed');
      raced.preconditionFailed = true;
      addLeadEngagement.mockRejectedValueOnce(raced).mockResolvedValueOnce({});
      // Lead changed, but not by another invite mirror.
      getLeadById.mockResolvedValue({ ...lead(), updatedAt: '2026-07-31T11:00:00.000Z' });

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenLastCalledWith(
        LIST, 'lead_existing', expect.anything(),
        { expectedUpdatedAt: '2026-07-31T11:00:00.000Z' },
      );
    });

    it('gives up rather than appending blind under sustained contention', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      const raced: any = new Error('precondition failed');
      raced.preconditionFailed = true;
      addLeadEngagement.mockRejectedValue(raced);
      getLeadById.mockResolvedValue(lead());

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(res?.engagementLogged).toBe(false);
      expect(addLeadEngagement).toHaveBeenCalledTimes(3);
    });

    it('stops if the lead disappears mid-race', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      const raced: any = new Error('precondition failed');
      raced.preconditionFailed = true;
      addLeadEngagement.mockRejectedValueOnce(raced);
      getLeadById.mockResolvedValue(null);

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(res?.engagementLogged).toBe(false);
    });

    it('appends a brand-new lead through the unified (dedup-checked) path', async () => {
      // The created path no longer short-circuits to an unconditional append: it
      // flows through the same CAS/idempotency loop as every other path, so a lead
      // adopted from a concurrent create cannot double-log the same invitation.
      findLeadByLinkedinInList.mockResolvedValue(null);
      await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_new_1', expect.anything(), expect.anything());
    });

    it('adopts the winner and does not create a duplicate when a concurrent create wins the race', async () => {
      // Greptile P1: two mirrors creating the same absent invitee at once used to
      // insert two leads. The loser's fail-if-exists create now throws
      // leadAlreadyExists; the mirror adopts the winner's lead by its deterministic id.
      findLeadByLinkedinInList.mockResolvedValue(null);
      const raceErr: any = new Error('exists'); raceErr.leadAlreadyExists = true;
      createLead.mockRejectedValueOnce(raceErr);
      // The winner's lead, resolved by the deterministic id via getLeadById.
      getLeadById.mockResolvedValueOnce({
        leadId: 'lead_li_winner', listId: LIST, status: 'contacted', updatedAt: '2026-08-03T00:00:00.000Z',
      });

      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });

      expect(res).toEqual({ leadId: 'lead_li_winner', listId: LIST, created: false, engagementLogged: true });
      // Exactly one create attempt was made — no duplicate lead spawned.
      expect(createLead).toHaveBeenCalledTimes(1);
      expect(getLeadById).toHaveBeenCalledWith(LIST, expect.stringMatching(/^lead_li_[0-9a-f]+$/));
    });

    it('appends unguarded when the lead has no updatedAt to compare against', async () => {
      // CAS against '' would fail every retry and drop the attribution entirely;
      // the guard is hardening, so losing the record is the worse outcome.
      findLeadByLinkedinInList.mockResolvedValue({
        leadId: 'lead_existing', listId: LIST, status: 'contacted', linkedin: PROFILE,
      });
      const res = await mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      });
      expect(res?.engagementLogged).toBe(true);
      expect(addLeadEngagement).toHaveBeenCalledWith(LIST, 'lead_existing', expect.anything(), {});
    });

    it('propagates a non-race error instead of silently dropping the engagement', async () => {
      findLeadByLinkedinInList.mockResolvedValue(lead());
      addLeadEngagement.mockRejectedValue(new Error('dynamo down'));
      await expect(mirrorLinkedInInviteToCrm({
        listId: LIST, linkedinUrl: PROFILE, accountId: 'acct_1', invitationId: 'inv_1',
      })).rejects.toThrow('dynamo down');
    });
  });
});

// ENG-1719 / CodeRabbit on PR #2801. The first version of recordInviteWithdrawnInCrm
// had the duplicate GUARD but not the CAS: addLeadEngagement appends
// unconditionally unless expectedUpdatedAt is supplied, so the read and the append
// are two operations and two concurrent drains can both observe "not present" and
// both append.
describe('recordInviteWithdrawnInCrm', () => {
  const URL = 'https://www.linkedin.com/in/withdrawee/';
  // What normalizeLinkedInUrl stores — the trailing slash is stripped, so a
  // fixture using the raw URL would never match the duplicate check.
  const NORM = 'https://www.linkedin.com/in/withdrawee';
  const lead = (engagements: any[] = [], updatedAt = '2026-09-01T00:00:00.000Z') => ({
    leadId: 'lead_w1', updatedAt, engagements,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    addLeadEngagement.mockResolvedValue({});
    getLeadById.mockResolvedValue(null);
  });

  it('guards the append on the lead being unchanged since the read', async () => {
    findLeadByLinkedinInList.mockResolvedValue(lead());

    await recordInviteWithdrawnInCrm({
      userId: 'u1', accountId: 'acc-1', linkedinUrl: URL, invitationId: 'inv-1', listId: LIST,
    });

    expect(addLeadEngagement).toHaveBeenCalledWith(
      LIST, 'lead_w1',
      expect.objectContaining({ eventType: INVITE_WITHDRAWN_EVENT }),
      { expectedUpdatedAt: '2026-09-01T00:00:00.000Z' },
    );
  });

  it('on a lost race, re-reads and skips when the winner already wrote it', async () => {
    findLeadByLinkedinInList.mockResolvedValue(lead());
    const precondition: any = new Error('stale'); precondition.preconditionFailed = true;
    addLeadEngagement.mockRejectedValueOnce(precondition);
    // The winner's engagement is present on re-read.
    getLeadById.mockResolvedValue(lead([{
      eventType: INVITE_WITHDRAWN_EVENT,
      eventData: { linkedin: NORM, accountId: 'acc-1', invitationId: 'inv-1' },
    }], '2026-09-01T00:00:05.000Z'));

    const res = await recordInviteWithdrawnInCrm({
      userId: 'u1', accountId: 'acc-1', linkedinUrl: URL, invitationId: 'inv-1', listId: LIST,
    });

    expect(res).toEqual({ leadId: 'lead_w1', listId: LIST, engagementLogged: true });
    // One failed attempt, then the duplicate check stops it — no blind second append.
    expect(addLeadEngagement).toHaveBeenCalledTimes(1);
  });

  it('does not append twice for the same withdrawal', async () => {
    findLeadByLinkedinInList.mockResolvedValue(lead([{
      eventType: INVITE_WITHDRAWN_EVENT,
      eventData: { linkedin: NORM, accountId: 'acc-1', invitationId: 'inv-1' },
    }]));

    await recordInviteWithdrawnInCrm({
      userId: 'u1', accountId: 'acc-1', linkedinUrl: URL, invitationId: 'inv-1', listId: LIST,
    });

    expect(addLeadEngagement).not.toHaveBeenCalled();
  });

  it('never creates a lead — a withdrawal is not an act of outreach', async () => {
    findLeadByLinkedinInList.mockResolvedValue(null);

    const res = await recordInviteWithdrawnInCrm({
      userId: 'u1', accountId: 'acc-1', linkedinUrl: URL, invitationId: 'inv-1', listId: LIST,
    });

    expect(res).toBeNull();
    expect(createLead).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    expect(addLeadEngagement).not.toHaveBeenCalled();
  });
});
