/**
 * ENG-2687: password registration writes two events to the same account row: the visitor link
 * (props `linked`) and the registration signal (props `method`). The row keeps the last write's
 * props, so the registration signal must start only after the link write has finished.
 */
import express from 'express';
import request from 'supertest';

// ---- Mocks BEFORE controller import ----------------------------------------

const mockGetUserByEmail = jest.fn();
const mockCreateUser = jest.fn();
const mockUpdateUser = jest.fn();

jest.mock('../services/db', () => ({
  userDb: {
    getUserByEmail: (...args: unknown[]) => mockGetUserByEmail(...args),
    createUser: (...args: unknown[]) => mockCreateUser(...args),
    updateUser: (...args: unknown[]) => mockUpdateUser(...args),
  },
  taskDb: {},
  subscriberDb: {},
  orgDb: {
    getOrgWithPendingInviteForEmail: jest.fn().mockResolvedValue(null),
    getOrgsWithAutoJoinDomain: jest.fn().mockResolvedValue([]),
  },
}));

const signalOrder: string[] = [];
let releaseLink: (() => void) | undefined;
const mockLinkVisitorToAccount = jest.fn();
const mockEmitAppSignal = jest.fn();
jest.mock('../services/serverSignalEmitter', () => ({
  linkVisitorToAccount: (...a: unknown[]) => mockLinkVisitorToAccount(...a),
  emitAppSignal: (...a: unknown[]) => mockEmitAppSignal(...a),
}));

jest.mock('../services/waitlistDb', () => ({
  waitlistDb: { getByEmail: jest.fn().mockResolvedValue(null) },
}));

jest.mock('../services/emailService', () => ({
  emailService: {
    sendEmail: jest.fn().mockResolvedValue(undefined),
    sendTeamIntroductionEmail: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../services/subscriptionService', () => ({
  getTierConfig: jest.fn().mockResolvedValue({ allowedPages: ['home'], allowedSkills: [] }),
  DEFAULT_PAGES: ['home'],
}));

jest.mock('../services/crmAutoSyncService', () => ({
  syncNewUserToLeadList: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../types/attribution', () => ({
  normalizeAttribution: jest.fn().mockReturnValue(null),
}));

jest.mock('../services/contactCaptureHooks', () => ({
  onUserRegistered: jest.fn().mockResolvedValue(null),
}));

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn().mockResolvedValue(true),
}));

jest.mock('jsonwebtoken', () => ({
  sign: jest.fn().mockReturnValue('test.jwt.token'),
}));

const mockSendCapiLeadEvent = jest.fn();
jest.mock('../services/metaService', () => ({
  metaService: {
    sendCapiLeadEvent: (...args: unknown[]) => mockSendCapiLeadEvent(...args),
  },
}));

const mockNoteSignup = jest.fn().mockResolvedValue(true);
jest.mock('../services/journeyMilestones', () => ({
  noteSignup: (...a: unknown[]) => mockNoteSignup(...a),
  noteProductUse: jest.fn().mockResolvedValue(undefined),
}));

import { register } from '../controllers/auth';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.post('/register', register);
  return app;
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.AGENTWEB_META_PIXEL_ID = 'test-pixel';
  process.env.AGENTWEB_META_CAPI_ACCESS_TOKEN = 'test-capi';
  mockGetUserByEmail.mockResolvedValue(null);
  mockCreateUser.mockResolvedValue({ userId: 'uuid-u1', email: 'new@user.com', isAdmin: false, roles: ['customer'] });
  mockUpdateUser.mockResolvedValue({ userId: 'uuid-u1' });
  mockSendCapiLeadEvent.mockResolvedValue({ success: true });
});

describe('ENG-2687 register: visitor link, then the registration signal', () => {
  beforeEach(() => {
    signalOrder.length = 0;
    releaseLink = undefined;
    mockLinkVisitorToAccount.mockImplementation(() => {
      signalOrder.push('link:start');
      return new Promise<boolean>((resolve) => {
        releaseLink = () => { signalOrder.push('link:end'); resolve(true); };
      });
    });
    mockEmitAppSignal.mockImplementation(async (_user: unknown, name: string) => {
      signalOrder.push(`signal:${name}`);
      return true;
    });
  });

  const post = (extra: Record<string, unknown> = {}) =>
    request(makeApp()).post('/register').send({ email: 'new@user.com', password: 'ValidPass123!', ...extra });

  it('does not start the registration signal while the link write is still in flight', async () => {
    const res = await post({ visitorId: 'v-1' });
    expect(res.status).toBe(201);
    await flush();
    expect(signalOrder).toEqual(['link:start']);

    releaseLink!();
    await flush();
    expect(signalOrder).toEqual(['link:start', 'link:end', 'signal:registration_completed']);
    expect(mockLinkVisitorToAccount).toHaveBeenCalledWith(expect.objectContaining({ userId: 'uuid-u1' }), 'registration_completed', 'v-1');
    expect(mockEmitAppSignal).toHaveBeenCalledWith(expect.any(Object), 'registration_completed', { method: 'password' });
  });

  it('answers 201 without waiting for either write', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(signalOrder).not.toContain('link:end');
  });

  it('still sends the registration signal when the link write rejects', async () => {
    mockLinkVisitorToAccount.mockImplementation(() => { signalOrder.push('link:start'); return Promise.reject(new Error('ddb down')); });
    const res = await post({ visitorId: 'v-1' });
    expect(res.status).toBe(201);
    await flush();
    await flush();
    expect(signalOrder).toEqual(['link:start', 'signal:registration_completed']);
  });

  it('a registration signal that rejects does not surface as an unhandled rejection or change the response', async () => {
    mockLinkVisitorToAccount.mockResolvedValue(true);
    mockEmitAppSignal.mockRejectedValue(new Error('signal down'));
    const res = await post();
    expect(res.status).toBe(201);
    await flush();
    await flush();
    expect(mockEmitAppSignal).toHaveBeenCalledTimes(1);
  });
});
