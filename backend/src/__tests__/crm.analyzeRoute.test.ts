/**
 * ENG-2840 (W2-11a): `POST /api/crm/lists/:listId/analyze`, the portal route Emma's own `analyze_crm_data` calls. It now runs the usage
 * admission of the metered /api/emma routes (`requireEmmaTokenBudget` -> `checkTokenUsage(userId, TURN_ADMISSION)`) before it reads
 * anything, and refuses a `time_range_days` that is not a positive number (it used to become an invalid date and a 500). Everything else is
 * as before: the old instruction check with no length cap, any positive number of days (a numeric string or a fraction too), and the shared
 * analysis without limits (every lead, every event, no single flight, Emma's default model limit).
 *
 * Mock harness copied from crm.clickIdCoverageRoute.test.ts (the established way to mount this router without its dependency graph). The
 * analysis itself is covered in crmAnalysis.test.ts; the 'unbounded' block below runs the real one behind this route, on doubles.
 */

const mockCheckUsage = jest.fn();
jest.mock('../services/tokenUsageService', () => ({
  checkTokenUsage: (...a: any[]) => mockCheckUsage(...a),
  TURN_ADMISSION: { recordAdmission: true },
  toCustomerTokenUsage: () => ({ percentUsed: 100 }),
}));

const mockRun = jest.fn();
jest.mock('../services/crmAnalysis', () => ({
  ...jest.requireActual('../services/crmAnalysis'),
  runCrmAnalysis: (...a: any[]) => mockRun(...a),
}));

const mockCanAccess = jest.fn();
jest.mock('../services/crmAccessControl', () => ({
  ...jest.requireActual('../services/crmAccessControl'),
  canAccessCrmList: (...a: any[]) => mockCanAccess(...a),
}));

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

jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

jest.mock('aws-sdk', () => {
  return {
    DynamoDB: Object.assign(
      jest.fn().mockImplementation(() => ({
        createTable: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        waitFor: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
      })),
      {
        DocumentClient: jest.fn().mockImplementation(() => ({
          scan: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
        })),
      }
    ),
    SecretsManager: jest.fn().mockImplementation(() => ({
      getSecretValue: jest.fn().mockReturnValue({
        promise: jest.fn().mockResolvedValue({ SecretString: '{}' }),
      }),
    })),
  };
});

// The email events query of the real analysis (the 'unbounded' block); empty otherwise.
const mockQuery = jest.fn();
jest.mock('../config/aws', () => ({
  dynamodb: {
    get: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    put: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    update: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    delete: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    query: (...a: any[]) => ({ promise: () => mockQuery(...a) }),
    scan: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
  },
}));

const mockGetList = jest.fn();
const mockGetLeads = jest.fn();
const mockGetUser = jest.fn();
jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: (...a: any[]) => mockGetList(...a), getLeadsByListId: (...a: any[]) => mockGetLeads(...a) },
  taskDb: {},
  subscriberDb: {},
  userDb: { getUserById: (...a: any[]) => mockGetUser(...a) },
  orgDb: {},
}));
const mockUpload = jest.fn();
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: (...a: any[]) => mockUpload(...a) }));
const mockAnalyse = jest.fn();
jest.mock('../emma/impl/searchResearch', () => ({ performDataAnalysis: (...a: any[]) => mockAnalyse(...a) }));

jest.mock('../services/dealDb', () => ({
  dealDb: {},
  DealAuthError: class extends Error {},
  DealNotFoundError: class extends Error {},
  DEAL_STAGES: [],
}));

jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), setSetting: jest.fn() } }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: {} }));
jest.mock('../services/contactSyncService', () => ({ syncContact: jest.fn() }));
jest.mock('../services/internalEnrichmentService', () => ({
  enrichContact: jest.fn(),
  defaultEnrichmentCache: {},
}));
jest.mock('../services/contactDedupService', () => ({ dedupContactsForUser: jest.fn() }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: {} }));
jest.mock('../services/externalCrmSyncService', () => ({ externalCrmSyncService: {} }));
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: {} }));

const mockUser: { userId: string; email: string; isAdmin: boolean } = { userId: 'user-A', email: 'a@example.com', isAdmin: false };

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = mockUser.userId ? { userId: mockUser.userId, email: mockUser.email, isAdmin: mockUser.isAdmin } : undefined;
    next();
  },
  AuthenticatedRequest: {},
}));

import express from 'express';
import request from 'supertest';
import router from '../routes/crm';
import { CRM_SHARING_DISABLED_MESSAGE } from '../services/crmAccessControl';

const app = express();
app.use(express.json());
app.use('/api/crm', router);

const analyze = (body: unknown, listId = 'list-1') => request(app).post(`/api/crm/lists/${listId}/analyze`).send(body as any);
const VALID = { instruction: 'open rate by week' };
const RESULT = { success: true, message: 'Data analysis completed successfully', analysis: 'a', codeExecuted: true, formattedContent: 'a' };

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.userId = 'user-A';
  mockCheckUsage.mockResolvedValue({ allowed: true });
  mockGetList.mockResolvedValue({ listId: 'list-1', userId: 'user-A', name: 'Q4 leads' });
  mockCanAccess.mockResolvedValue(true);
  mockRun.mockReset().mockResolvedValue({ kind: 'analysed', result: RESULT });
  mockQuery.mockReset().mockResolvedValue({ Items: [] });
});

describe('admission (the /api/emma metered check), before any read', () => {
  it('refuses an account over its monthly usage with the shared 429, and reads nothing', async () => {
    mockCheckUsage.mockResolvedValue({ allowed: false, month: '2026-12' });
    const res = await analyze(VALID);
    expect(res.status).toBe(429);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.usageBlock).toBeDefined();
    expect(mockCheckUsage).toHaveBeenCalledWith('user-A', { recordAdmission: true });
    expect(mockGetList).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('runs before the body is even checked', async () => {
    mockCheckUsage.mockResolvedValue({ allowed: false, month: '2026-12' });
    expect((await analyze({})).status).toBe(429);
  });

  it('fails closed (500, fixed text) when the meter cannot be read', async () => {
    mockCheckUsage.mockRejectedValue(new Error('AW-TokenUsage throttled'));
    const res = await analyze(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'Failed to analyze CRM data' });
    expect(mockGetList).not.toHaveBeenCalled();
  });

  it('lets an account within its usage through, as the caller', async () => {
    const res = await analyze(VALID);
    expect(res.status).toBe(200);
    expect(mockCheckUsage).toHaveBeenCalledTimes(1);
  });
});

describe('answers', () => {
  it('keeps its existing answers: 400 without an instruction, 404 for a missing list, 403 for a list it may not read', async () => {
    expect((await analyze({})).body).toStrictEqual({ message: 'instruction is required' });
    mockGetList.mockResolvedValueOnce(null);
    const missing = await analyze(VALID);
    expect(missing.status).toBe(404);
    expect(missing.body).toStrictEqual({ message: 'Lead list not found' });
    mockCanAccess.mockResolvedValueOnce(false);
    const foreign = await analyze(VALID);
    expect(foreign.status).toBe(403);
    expect(foreign.body).toStrictEqual({ message: CRM_SHARING_DISABLED_MESSAGE });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each([[7], [''], [null], [false], [['open rate']], [{ text: 'open rate' }]])('refuses instruction %p with the old 400 before reading the list', async (instruction) => {
    const res = await analyze({ instruction });
    expect(res.status).toBe(400);
    expect(res.body).toStrictEqual({ message: 'instruction is required' });
    expect(mockGetList).not.toHaveBeenCalled();
  });

  it('accepts an instruction of any length, as before (no 2,000-character cap here)', async () => {
    const instruction = 'x'.repeat(20_000);
    const res = await analyze({ instruction });
    expect(res.status).toBe(200);
    expect(mockRun.mock.calls[0][0].instruction).toBe(instruction);
  });

  it.each([['x'], [-1], ['-1'], ['30 days'], [true], [{}], [[30]]])('refuses time_range_days %p with 400 (it used to be a 500) before reading the list', async (days) => {
    const res = await analyze({ ...VALID, time_range_days: days });
    expect(res.status).toBe(400);
    expect(res.body).toStrictEqual({ message: 'time_range_days must be a positive number of days' });
    expect(mockGetList).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each([
    ['30', 30], [30, 30], [7.5, 7.5], [730, 730], [1, 1],
    [0, undefined], [null, undefined], ['', undefined], [false, undefined],
  ])('accepts time_range_days %p as %p days', async (days, expected) => {
    const res = await analyze({ ...VALID, time_range_days: days });
    expect(res.status).toBe(200);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0].timeRangeDays).toBe(expected);
  });

  it('treats an absent time_range_days as every event', async () => {
    await analyze(VALID);
    expect(mockRun.mock.calls[0][0]).toStrictEqual({
      userId: 'user-A', list: { listId: 'list-1', name: 'Q4 leads' }, instruction: VALID.instruction, timeRangeDays: undefined,
    });
  });

  it('runs the shared analysis as the caller, on the path list, without limits (every lead, every event, Emma\'s default model limit)', async () => {
    const res = await analyze({ ...VALID, time_range_days: 30 });
    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual(RESULT);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0]).toStrictEqual({
      userId: 'user-A',
      list: { listId: 'list-1', name: 'Q4 leads' },
      instruction: VALID.instruction,
      timeRangeDays: 30,
    });
    expect(mockRun.mock.calls[0][0]).not.toHaveProperty('limits');
    expect(mockCanAccess).toHaveBeenCalledWith('user-A', expect.objectContaining({ listId: 'list-1' }));
  });

  it('maps a failed upload to its fixed 500 text', async () => {
    mockRun.mockResolvedValue({ kind: 'upload_failed' });
    const res = await analyze(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'Failed to upload CRM data files for analysis' });
  });

  it('answers a thrown failure with its fixed 500 text', async () => {
    mockRun.mockRejectedValue(new Error('AW-Leads throttled'));
    const res = await analyze(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'Failed to analyze CRM data' });
  });
});

/**
 * The real shared analysis behind this route (only its data sources are doubles): the MCP route's limits never apply here, so a list over
 * the MCP lead cap is analysed in full, the events are not capped, and a second analysis of the same user is not refused while one runs.
 */
describe('unbounded (the real runCrmAnalysis behind the route)', () => {
  const actual = jest.requireActual('../services/crmAnalysis');
  const OK = { success: true, analysis: 'done', codeExecuted: true };

  /** A list of `total` leads served in DynamoDB-like pages of at most `limit`. */
  function serveLeads(total: number) {
    mockGetLeads.mockImplementation(async (_listId: string, limit: number, lastKey?: { at: number }) => {
      const start = lastKey?.at ?? 0;
      const end = Math.min(total, start + limit);
      const items = Array.from({ length: end - start }, (_, i) => ({ leadId: `lead-${start + i}`, listId: 'list-1', email: `l${start + i}@x.test` }));
      return { items, lastEvaluatedKey: end < total ? { at: end } : null };
    });
  }

  /** `total` email events in pages of 1,000. */
  function serveEvents(total: number) {
    mockQuery.mockImplementation(async (params: any) => {
      const start = params.ExclusiveStartKey?.at ?? 0;
      const end = Math.min(total, start + 1000);
      const Items = Array.from({ length: end - start }, (_, i) => ({
        eventId: `ev-${start + i}`, leadEmail: 'l@x.test', eventType: 'email.opened', emailId: 'm', createdAt: new Date(Date.UTC(2026, 0, 1) + (start + i) * 1000).toISOString(),
      }));
      return { Items, LastEvaluatedKey: end < total ? { at: end } : undefined };
    });
  }

  const uploadedLines = (prefix: string): string[] => {
    const call = mockUpload.mock.calls.find((c) => String(c[1]).startsWith(prefix));
    return call ? (call[0] as Buffer).toString('utf-8').split('\n') : [];
  };

  beforeEach(() => {
    actual.resetCrmAnalysisState();
    mockRun.mockImplementation((...a: any[]) => actual.runCrmAnalysis(...a));
    mockGetLeads.mockReset();
    mockGetUser.mockReset().mockResolvedValue({ userId: 'user-A', emailDomain: 'a.example' });
    mockUpload.mockReset().mockImplementation(async (_buf: Buffer, name: string, userId: string) => ({ success: true, url: `https://bucket.example/users/${userId}/${name}` }));
    mockAnalyse.mockReset().mockResolvedValue(OK);
    serveLeads(3);
    serveEvents(5);
  });

  it('analyses a list of 8,000 leads (over the MCP route\'s 5,000 cap) and every event (over its 50,000 cap), with Emma\'s default model limit', async () => {
    serveLeads(8000);
    serveEvents(actual.MAX_ANALYSIS_EVENTS + 1000);
    const res = await analyze(VALID);
    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual(OK);
    expect(mockCheckUsage).toHaveBeenCalledWith('user-A', { recordAdmission: true });
    expect(mockGetLeads).toHaveBeenCalledTimes(16);
    expect(uploadedLines('crm_leads_')).toHaveLength(8001);
    expect(uploadedLines('crm_email_events_')).toHaveLength(actual.MAX_ANALYSIS_EVENTS + 1001);
    expect(mockAnalyse).toHaveBeenCalledTimes(1);
    expect(mockAnalyse.mock.calls[0]).toHaveLength(3);
    expect(mockAnalyse.mock.calls[0][1]).not.toMatch(/only the newest/);
    expect(mockAnalyse.mock.calls[0][2]).toBe('user-A');
  });

  it('does not refuse a second analysis of the same user while one is running (no 429)', async () => {
    let entered: () => void = () => undefined;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    let finish: (v: unknown) => void = () => undefined;
    mockAnalyse.mockImplementationOnce(() => { entered(); return new Promise((resolve) => { finish = resolve; }); });
    const first = analyze(VALID).then((r) => r);
    await firstEntered;
    const second = await analyze(VALID);
    expect(second.status).toBe(200);
    expect(second.body).toStrictEqual(OK);
    finish(OK);
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(firstRes.body).toStrictEqual(OK);
    expect(mockAnalyse).toHaveBeenCalledTimes(2);
  });

  it('still runs the usage admission first: an account over its usage reads nothing, whatever the list size', async () => {
    serveLeads(8000);
    mockCheckUsage.mockResolvedValue({ allowed: false, month: '2026-12' });
    const res = await analyze(VALID);
    expect(res.status).toBe(429);
    expect(mockGetList).not.toHaveBeenCalled();
    expect(mockGetLeads).not.toHaveBeenCalled();
    expect(mockAnalyse).not.toHaveBeenCalled();
  });
});
