/**
 * Tests for the HMAC-signed unsubscribe verification on
 *   POST /api/crm/public/lists/:listId/leads/:leadId/group-email-unsubscribe
 *
 * Behaviour we want:
 *  - sig is provided AND valid -> success
 *  - sig is provided AND invalid -> 403
 *  - no sig provided AND email matches lead -> success (legacy path)
 *  - no sig provided AND email mismatches lead -> 403
 */

jest.mock('../server', () => ({
  io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() },
  app: {},
}));

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadById: jest.fn(),
    updateLead: jest.fn(),
    getLeadListById: jest.fn(),
  },
  taskDb: {},
  subscriberDb: {},
  userDb: {},
}));

jest.mock('../services/contactCaptureHooks', () => ({
  onPublicFormSubmitted: jest.fn(),
  onPublicPageVisited: jest.fn(),
}));

jest.mock('../services/contactEventsDb', () => ({
  PUBLIC_LOGGABLE_EVENT_TYPES: new Set(['form.submitted', 'page.visited']),
}));

const mockOurLeadRowsFor = jest.fn();
jest.mock('../services/contactGuard', () => ({ ourLeadRowsFor: (...a: any[]) => mockOurLeadRowsFor(...a) }));

const ORIGINAL_SECRET = process.env.JWT_SECRET;

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-for-unsubscribe';
});

afterAll(() => {
  process.env.JWT_SECRET = ORIGINAL_SECRET;
});

import express from 'express';
import request from 'supertest';
import publicRouter from '../routes/crmPublic';
import { crmDb } from '../services/db';
import { signUnsubscribeUrl } from '../utils/unsubscribeUrl';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/api/crm/public', publicRouter);

beforeEach(() => {
  jest.clearAllMocks();
  (crmDb.getLeadById as jest.Mock).mockResolvedValue({
    leadId: 'lead-1',
    email: 'user@test.com',
  });
  (crmDb.updateLead as jest.Mock).mockResolvedValue({});
  (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'owner-1' });
  mockOurLeadRowsFor.mockResolvedValue([]);
});

const path = '/api/crm/public/lists/list-1/leads/lead-1/group-email-unsubscribe';

function getSig(listId: string, leadId: string, email: string): string {
  const url = signUnsubscribeUrl({
    baseUrl: 'https://app.agentweb.pro',
    listId,
    leadId,
    email,
  });
  return new URL(url).searchParams.get('sig')!;
}

describe('ENG-2367: RFC 8058 one-click POST to the List-Unsubscribe header URL', () => {
  it('unsubscribes from a form-encoded List-Unsubscribe=One-Click body with signed query params', async () => {
    const { signOneClickUnsubscribeUrl } = await import('../utils/unsubscribeUrl');
    const u = new URL(signOneClickUnsubscribeUrl({ baseUrl: 'https://api.agentweb.pro', listId: 'list-1', leadId: 'lead-1', email: 'user@test.com' }));
    expect(u.pathname).toBe(path);
    const res = await request(app)
      .post(u.pathname + u.search)
      .type('form')
      .send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-1', 'lead-1', expect.objectContaining({ unsubscribedFromGroupEmail: true }));
  });

  it('rejects a one-click POST whose query sig is forged', async () => {
    const res = await request(app)
      .post(`${path}?email=user%40test.com&sig=${'0'.repeat(64)}`)
      .type('form')
      .send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });
});

describe('POST /api/crm/public/.../group-email-unsubscribe (HMAC fix)', () => {
  it('a signed link still marks its row after the address was changed, and no other row', async () => {
    (crmDb.getLeadById as jest.Mock).mockResolvedValueOnce({ leadId: 'lead-1', email: 'new@test.com' });
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: getSig('list-1', 'lead-1', 'user@test.com') });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalledTimes(1);
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-1', 'lead-1', expect.objectContaining({ contactStatus: 'unsubscribed' }));
    expect(mockOurLeadRowsFor).not.toHaveBeenCalled();
  });

  it('accepts a valid signature regardless of the email-match check', async () => {
    const sig = getSig('list-1', 'lead-1', 'user@test.com');
    const res = await request(app).post(path).send({
      email: 'user@test.com',
      sig,
    });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalled();
  });

  it('rejects with 403 when sig is provided but invalid (tampered)', async () => {
    const sig = getSig('list-EVIL', 'lead-1', 'user@test.com'); // signed for wrong list
    const res = await request(app).post(path).send({
      email: 'user@test.com',
      sig,
    });
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('rejects with 403 when sig is provided but malformed', async () => {
    const res = await request(app).post(path).send({
      email: 'user@test.com',
      sig: 'not-a-real-sig',
    });
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('falls back to email-match check when no sig provided (legacy URLs)', async () => {
    const res = await request(app).post(path).send({
      email: 'user@test.com',
    });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalled();
  });

  it('returns 403 when no sig and email mismatches', async () => {
    const res = await request(app).post(path).send({
      email: 'attacker@test.com',
    });
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('returns 400 when email is missing entirely', async () => {
    const res = await request(app).post(path).send({});
    expect(res.status).toBe(400);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });
});

// ─── A.3: Resubscribe HMAC parity (added Phase 4) ───────────────────────────
//
// Re-enabling sends after a lead opted out is a privilege-escalation surface
// with the same shape as unsubscribe. Resubscribe should accept HMAC sig and
// fall back to email-match for legacy URLs the same way.
const resubPath = '/api/crm/public/lists/list-1/leads/lead-1/group-email-resubscribe';

describe('POST /api/crm/public/.../group-email-resubscribe (HMAC fix)', () => {
  it('accepts a valid signature', async () => {
    const sig = getSig('list-1', 'lead-1', 'user@test.com');
    const res = await request(app).post(resubPath).send({
      email: 'user@test.com',
      sig,
    });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalled();
  });

  it('rejects with 403 when sig is provided but tampered', async () => {
    const sig = getSig('list-EVIL', 'lead-1', 'user@test.com');
    const res = await request(app).post(resubPath).send({
      email: 'user@test.com',
      sig,
    });
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('falls back to email-match when no sig (legacy URLs)', async () => {
    const res = await request(app).post(resubPath).send({
      email: 'user@test.com',
    });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalled();
  });

  it('returns 403 when no sig and email mismatches', async () => {
    const res = await request(app).post(resubPath).send({
      email: 'attacker@test.com',
    });
    expect(res.status).toBe(403);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });
});

describe('ENG-3401: one opt-out covers every row of that person for this customer', () => {
  it("marks the named row and every other row of ours with the same address (other lists keep sending otherwise)", async () => {
    mockOurLeadRowsFor.mockResolvedValue([
      { listId: 'list-1', leadId: 'lead-1', email: 'user@test.com' },
      { listId: 'list-2', leadId: 'lead-9', email: 'user@test.com' },
      { listId: 'list-3', leadId: 'lead-7', email: 'user@test.com' },
    ]);
    const sig = getSig('list-1', 'lead-1', 'user@test.com');
    const res = await request(app).post(path).send({ email: 'user@test.com', sig });
    expect(res.status).toBe(200);
    expect(mockOurLeadRowsFor).toHaveBeenCalledWith(['owner-1'], 'user@test.com');
    const marked = (crmDb.updateLead as jest.Mock).mock.calls.map(([l, id, f]) => `${l}/${id}/${f.contactStatus}/${f.contactStatusUpdatedBy}`);
    expect(marked.sort()).toEqual(['list-1/lead-1/unsubscribed/lead-self', 'list-2/lead-9/unsubscribed/lead-self', 'list-3/lead-7/unsubscribed/lead-self']);
  });

  it('a failure on the other rows does not fail the request (the named row is done) and nothing names the address in the log', async () => {
    mockOurLeadRowsFor.mockRejectedValue(new Error('user@test.com lookup failed'));
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: getSig('list-1', 'lead-1', 'user@test.com') });
    expect(res.status).toBe(200);
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-1', 'lead-1', expect.objectContaining({ contactStatus: 'unsubscribed' }));
    expect(err.mock.calls.flat().join(' ')).not.toContain('user@test.com');
    err.mockRestore();
  });

  it('WITHOUT a signature only the named row is marked: anyone can add a lead to a public list and know its address', async () => {
    mockOurLeadRowsFor.mockResolvedValue([{ listId: 'list-2', leadId: 'lead-9', email: 'user@test.com' }]);
    const res = await request(app).post(path).send({ email: 'user@test.com' });
    expect(res.status).toBe(200);
    expect(mockOurLeadRowsFor).not.toHaveBeenCalled();
    expect((crmDb.updateLead as jest.Mock).mock.calls.map(([l, id]) => `${l}/${id}`)).toEqual(['list-1/lead-1']);
  });

  it('an old link whose row now holds another address marks only that row, never the new address elsewhere', async () => {
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: 'new@test.com' });
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: getSig('list-1', 'lead-1', 'user@test.com') });
    expect(res.status).toBe(200);
    expect(mockOurLeadRowsFor).not.toHaveBeenCalled();
    expect(crmDb.updateLead).toHaveBeenCalledTimes(1);
  });

  it('a row that is already do-not-contact keeps its own reason; a row that fails once is tried again', async () => {
    mockOurLeadRowsFor.mockResolvedValue([
      { listId: 'list-2', leadId: 'bounced', contactStatus: 'do-not-contact', contactStatusReason: 'bounced' },
      { listId: 'list-3', leadId: 'flaky' },
    ]);
    let flaky = 0;
    (crmDb.updateLead as jest.Mock).mockImplementation(async (_l: string, id: string) => { if (id === 'flaky' && flaky++ === 0) throw new Error('throttled'); return {}; });
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: getSig('list-1', 'lead-1', 'user@test.com') });
    expect(res.status).toBe(200);
    expect((crmDb.updateLead as jest.Mock).mock.calls.map(([, id]) => id)).toEqual(['lead-1', 'flaky', 'flaky']);
  });

  it('a row that keeps failing is logged as a count, without the address, and the request still succeeds', async () => {
    mockOurLeadRowsFor.mockResolvedValue([{ listId: 'list-3', leadId: 'broken' }]);
    (crmDb.updateLead as jest.Mock).mockImplementation(async (_l: string, id: string) => { if (id === 'broken') throw new Error('user@test.com'); return {}; });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: getSig('list-1', 'lead-1', 'user@test.com') });
    expect(res.status).toBe(200);
    expect(err.mock.calls.flat().join(' ')).toContain('1 of 1 other rows');
    expect(err.mock.calls.flat().join(' ')).not.toContain('user@test.com');
    err.mockRestore();
  });

  it('a forged link marks nobody, not even the other rows', async () => {
    const res = await request(app).post(path).send({ email: 'user@test.com', sig: '0'.repeat(64) });
    expect(res.status).toBe(403);
    expect(mockOurLeadRowsFor).not.toHaveBeenCalled();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });
});

