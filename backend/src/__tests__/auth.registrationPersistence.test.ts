import express from 'express';
import request from 'supertest';

const mockRecordZomaSignup = jest.fn();
jest.mock('../services/signupAttributionService', () => ({ recordSignupAttribution: (...args: unknown[]) => mockRecordZomaSignup(...args) }), { virtual: true });

const mockGetUserByEmail = jest.fn();
const mockGetUserById = jest.fn();
const mockCreateUser = jest.fn();
const mockUpdateUser = jest.fn();
const mockGetOrgWithPendingInviteForEmail = jest.fn();
const mockGetOrgsWithAutoJoinDomain = jest.fn();
const mockAddPendingDomainJoinRequest = jest.fn();
const mockSyncNewUserToLeadList = jest.fn();
const mockOnUserRegistered = jest.fn();
const mockSendTeamIntroductionEmail = jest.fn();
const mockJwtSign = jest.fn();
const mockAdmitZoma = jest.fn();
jest.mock('../services/zomaAdmission', () => ({
  ...jest.requireActual('../services/zomaAdmission'),
  admitZomaSignup: (...args: unknown[]) => mockAdmitZoma(...args),
}));

jest.mock('../services/db', () => ({
  userDb: {
    getUserByEmail: (...args: unknown[]) => mockGetUserByEmail(...args),
    getUserById: (...args: unknown[]) => mockGetUserById(...args),
    createUser: (...args: unknown[]) => mockCreateUser(...args),
    updateUser: (...args: unknown[]) => mockUpdateUser(...args),
  },
  orgDb: {
    getOrgWithPendingInviteForEmail: (...args: unknown[]) =>
      mockGetOrgWithPendingInviteForEmail(...args),
    getOrgsWithAutoJoinDomain: (...args: unknown[]) => mockGetOrgsWithAutoJoinDomain(...args),
    addPendingDomainJoinRequest: (...args: unknown[]) => mockAddPendingDomainJoinRequest(...args),
  },
  taskDb: {},
  subscriberDb: {},
}));

jest.mock('../services/waitlistDb', () => ({
  waitlistDb: { getByEmail: jest.fn().mockResolvedValue(null) },
}));

jest.mock('../services/emailService', () => ({
  emailService: {
    sendEmail: jest.fn().mockResolvedValue(undefined),
    sendTeamIntroductionEmail: (...args: unknown[]) => mockSendTeamIntroductionEmail(...args),
  },
}));

jest.mock('../services/subscriptionService', () => ({
  getTierConfig: jest.fn().mockResolvedValue({ allowedPages: ['home'], allowedSkills: [] }),
  DEFAULT_PAGES: ['home'],
}));

jest.mock('../services/crmAutoSyncService', () => ({
  syncNewUserToLeadList: (...args: unknown[]) => mockSyncNewUserToLeadList(...args),
}));

jest.mock('../types/attribution', () => ({
  normalizeAttribution: jest.fn().mockReturnValue(null),
}));

jest.mock('../services/contactCaptureHooks', () => ({
  onUserRegistered: (...args: unknown[]) => mockOnUserRegistered(...args),
}));

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn().mockResolvedValue(true),
}));

jest.mock('jsonwebtoken', () => ({
  sign: (...args: unknown[]) => mockJwtSign(...args),
}));

import { register, googleCallback, EXPIRED_SIGNUP_LINK_MESSAGE } from '../controllers/auth';

const app = express();
app.use(express.json());
app.post('/register', register);

const registerRequest = (email = 'ghost@unresolvable.test') =>
  request(app)
    .post('/register')
    .send({ email, password: 'ValidPass123!', signupProduct: 'zoma' });

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserByEmail.mockResolvedValue(null);
  mockGetUserById.mockResolvedValue({ email: 'owner@unresolvable.test' });
  mockCreateUser.mockResolvedValue({
    userId: 'persisted-user',
    email: 'ghost@unresolvable.test',
    roles: ['customer'],
    isAdmin: false,
  });
  mockUpdateUser.mockResolvedValue({ userId: 'persisted-user' });
  mockGetOrgWithPendingInviteForEmail.mockResolvedValue(null);
  mockGetOrgsWithAutoJoinDomain.mockResolvedValue([]);
  mockSyncNewUserToLeadList.mockResolvedValue(undefined);
  mockOnUserRegistered.mockResolvedValue(undefined);
  mockSendTeamIntroductionEmail.mockResolvedValue(undefined);
  mockJwtSign.mockReturnValue('signed.jwt');
});

describe('C-suite account creation boundary', () => {
  it('reports persisted Zoma accounts without PII and never failed writes or existing users', async () => {
    expect((await registerRequest()).status).toBe(201);
    expect(mockRecordZomaSignup).toHaveBeenCalledWith({ accountId: 'persisted-user', zoma: true, isNew: true, code: undefined, cookies: undefined, path: 'web' });
    mockRecordZomaSignup.mockClear();
    mockCreateUser.mockResolvedValue(undefined);
    expect((await registerRequest()).status).toBe(503);
    expect(mockRecordZomaSignup).not.toHaveBeenCalled();
  });
  it('labels a sign-up from an MCP client\'s connect page "mcp", and any other Zoma sign-up "web"', async () => {
    await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', signupProduct: 'zoma', signupSource: 'mcp' });
    expect(mockRecordZomaSignup).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'persisted-user', path: 'mcp' }));
    await registerRequest();
    expect(mockRecordZomaSignup).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'persisted-user', path: 'web' }));
  });
  it('reports only new Zoma Google accounts', async () => {
    const { mintZomaSignupIntent, encodeGoogleOAuthState } = require('../services/zomaSignupIntent');
    const state = encodeGoogleOAuthState('customer', mintZomaSignupIntent());
    await googleCallback({ query: { state } } as any, '', '', { emails: [{ value: 'ghost@unresolvable.test' }] } as any, jest.fn());
    expect(mockRecordZomaSignup).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'persisted-user', zoma: true, isNew: true, path: 'mcp' }));
    mockRecordZomaSignup.mockClear();
    mockGetUserByEmail.mockResolvedValue({ userId: 'existing', roles: ['customer'] });
    await googleCallback({ query: { state } } as any, '', '', { emails: [{ value: 'ghost@unresolvable.test' }] } as any, jest.fn());
    expect(mockRecordZomaSignup).not.toHaveBeenCalled();
  });
});

describe('ENG-2881 registration admission boundary', () => {
  beforeEach(() => { process.env.ZOMA_WAITLIST_ENABLED = 'true'; });
  afterEach(() => { delete process.env.ZOMA_WAITLIST_ENABLED; });
  it.each(['emma_web', 'emma_mcp', undefined])('does not gate %s signup even when capacity is unavailable', async (signupProduct) => {
    mockAdmitZoma.mockRejectedValue(new Error('counter unavailable'));
    const r = await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', signupProduct });
    expect(r.status).toBe(201);
    expect(mockAdmitZoma).not.toHaveBeenCalled();
  });
  it('Zoma setup/MCP signed intent reserves a seat without signupProduct', async () => {
    const { mintZomaSignupIntent } = require('../services/zomaSignupIntent');
    mockAdmitZoma.mockResolvedValue('approved');
    const r = await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', signupSource: 'mcp', signupIntent: mintZomaSignupIntent() });
    expect(r.status).toBe(201);
    expect(mockAdmitZoma).toHaveBeenCalledWith('ghost@unresolvable.test');
  });
  it('does not reclassify an invalid Zoma intent as an Emma signup', async () => {
    const r = await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', signupIntent: 'expired-or-tampered' });
    expect(r.status).toBe(400);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
  it('approved registration creates an account with access', async () => {
    mockAdmitZoma.mockResolvedValue('approved');
    const r = await registerRequest();
    expect(r.status).toBe(201);
    expect(r.body.token).toBe('signed.jwt');
    expect(mockCreateUser).toHaveBeenCalled();
  });
  it('overflow returns waitlist shape without creating account or token', async () => {
    mockAdmitZoma.mockResolvedValue('waitlisted');
    const r = await registerRequest();
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ code: 'waitlisted', status: 'waitlisted', message: expect.any(String) });
    expect(mockCreateUser).not.toHaveBeenCalled();
    expect(mockJwtSign).not.toHaveBeenCalled();
  });
  it('OAuth signups on Emma portals never consult Zoma capacity', async () => {
    mockAdmitZoma.mockRejectedValue(new Error('counter unavailable'));
    for (const state of ['customer', 'genius', 'partner']) {
      const done = jest.fn();
      await googleCallback({ query: { state } } as any, '', '', { emails: [{ value: 'ghost@unresolvable.test' }] } as any, done);
      expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ userId: 'persisted-user' }));
    }
    expect(mockAdmitZoma).not.toHaveBeenCalled();
  });
  it('existing OAuth accounts bypass admission and remain enabled', async () => {
    mockGetUserByEmail.mockResolvedValue({ userId: 'existing', email: 'ghost@unresolvable.test', roles: ['customer'] });
    const done = jest.fn();
    await googleCallback({ query: { state: 'customer' } } as any, '', '', { emails: [{ value: 'ghost@unresolvable.test' }] } as any, done);
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ userId: 'existing' }));
  });
  it('admission outage fails closed', async () => {
    mockAdmitZoma.mockRejectedValue(new Error('unavailable'));
    expect((await registerRequest()).status).toBe(503);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
});

describe('register persistence boundary', () => {
  it('returns an actionable non-2xx and no token when createUser reports no persisted user', async () => {
    mockCreateUser.mockResolvedValue(undefined);

    const response = await registerRequest();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      message: 'We could not create your account. Please try again.',
      code: 'registration_persistence_failed',
    });
    expect(response.body.user).toBeUndefined();
    expect(mockJwtSign).not.toHaveBeenCalled();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it('returns the same actionable response when the persistence adapter throws', async () => {
    mockCreateUser.mockRejectedValue(new Error('DynamoDB write failed'));

    const response = await registerRequest();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      message: 'We could not create your account. Please try again.',
      code: 'registration_persistence_failed',
    });
    expect(mockUpdateUser).not.toHaveBeenCalled();
    expect(mockGetOrgWithPendingInviteForEmail).not.toHaveBeenCalled();
    expect(mockGetOrgsWithAutoJoinDomain).not.toHaveBeenCalled();
    expect(mockSyncNewUserToLeadList).not.toHaveBeenCalled();
    expect(mockOnUserRegistered).not.toHaveBeenCalled();
    expect(mockSendTeamIntroductionEmail).not.toHaveBeenCalled();
    expect(mockJwtSign).not.toHaveBeenCalled();
  });

  it('answers a concurrent duplicate signup that lost the account write with 400 User already exists', async () => {
    mockGetUserByEmail
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ userId: 'winner', email: 'ghost@unresolvable.test' });
    mockCreateUser.mockRejectedValue(new Error('ConditionalCheckFailedException'));

    const response = await registerRequest();

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ message: 'User already exists' });
    expect(mockUpdateUser).not.toHaveBeenCalled();
    expect(mockOnUserRegistered).not.toHaveBeenCalled();
    expect(mockJwtSign).not.toHaveBeenCalled();
  });

  it('creates no pending organization request when persistence fails', async () => {
    mockCreateUser.mockResolvedValue(undefined);
    mockGetOrgsWithAutoJoinDomain.mockResolvedValue([{ orgId: 'org-1' }]);

    await registerRequest();

    expect(mockGetOrgWithPendingInviteForEmail).not.toHaveBeenCalled();
    expect(mockGetOrgsWithAutoJoinDomain).not.toHaveBeenCalled();
    expect(mockAddPendingDomainJoinRequest).not.toHaveBeenCalled();
  });

  it('starts no CRM, timeline, or introduction-email side effect when persistence fails', async () => {
    mockCreateUser.mockResolvedValue(undefined);

    await registerRequest();

    expect(mockSyncNewUserToLeadList).not.toHaveBeenCalled();
    expect(mockOnUserRegistered).not.toHaveBeenCalled();
    expect(mockSendTeamIntroductionEmail).not.toHaveBeenCalled();
  });

  it('preserves the persisted company-domain registration path', async () => {
    mockCreateUser.mockResolvedValue({
      userId: 'persisted-user',
      email: 'member@agentweb.pro',
      roles: ['customer'],
      isAdmin: false,
    });

    const response = await registerRequest('member@agentweb.pro');

    expect(response.status).toBe(201);
    expect(response.body.token).toBe('signed.jwt');
    expect(mockUpdateUser).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ subscriptionType: 'Free' }),
    );
    expect(mockSyncNewUserToLeadList).toHaveBeenCalledTimes(1);
    expect(mockOnUserRegistered).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3124 Zoma signup is separate from Emma signup', () => {
  const { mintZomaSignupIntent, encodeGoogleOAuthState } = require('../services/zomaSignupIntent');
  const gmail = 'founder@gmail.com';
  const google = (state: string) => {
    const done = jest.fn();
    return googleCallback({ query: { state } } as any, '', '', { id: 'g-1', emails: [{ value: gmail }] } as any, done).then(() => done);
  };

  it('Google sign-in with a signed Zoma intent creates a personal-email account attributed to the consent flow', async () => {
    const done = await google(encodeGoogleOAuthState('customer', mintZomaSignupIntent()));
    expect(mockCreateUser).toHaveBeenCalledWith(gmail, expect.any(String), expect.any(String), true, false, ['customer'], expect.anything(), 'g-1', undefined, undefined, undefined);
    expect(mockUpdateUser).toHaveBeenCalledWith('persisted-user', expect.objectContaining({ signupSource: 'mcp' }));
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ userId: 'persisted-user', token: 'signed.jwt' }));
  });

  it('Google sign-in with a Zoma intent applies the Zoma capacity gate', async () => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    try {
      mockAdmitZoma.mockResolvedValue('waitlisted');
      const done = await google(encodeGoogleOAuthState('customer', mintZomaSignupIntent()));
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'waitlisted' }), null);
      expect(mockCreateUser).not.toHaveBeenCalled();
    } finally {
      delete process.env.ZOMA_WAITLIST_ENABLED;
    }
  });

  it.each([
    ['no intent', 'customer'],
    ['a tampered intent', `customer~${'9'.repeat(10)}.forged`],
  ])('Google sign-in with a personal email and %s is still rejected (Emma requires a company email)', async (_label, state) => {
    const done = await google(state);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'personal_email_not_allowed' }), null);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('email signup with a personal email and a signed Zoma intent is created', async () => {
    const r = await request(app).post('/register').send({ email: gmail, password: 'ValidPass123!', signupSource: 'mcp', signupIntent: mintZomaSignupIntent() });
    expect(r.status).toBe(201);
    expect(mockCreateUser).toHaveBeenCalled();
  });

  it.each([
    ['no intent', {}],
    ['the unsigned signupProduct marker', { signupProduct: 'zoma' }],
    ['a tampered intent', { signupIntent: '9999999999.forged' }],
  ])('email signup with a personal email and %s is rejected', async (_label, extra) => {
    const r = await request(app).post('/register').send({ email: gmail, password: 'ValidPass123!', ...extra });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('personal_email_not_allowed');
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
});

describe('ENG-2781 Databricks-origin signup skips the Zoma seat cap', () => {
  const { mintZomaSignupIntent, encodeGoogleOAuthState } = require('../services/zomaSignupIntent');
  const gmail = 'buyer@gmail.com';
  // Seats are full: only a signup flagged Databricks-origin gets through.
  const capFull = (_email: string, _deps?: unknown, origin?: { databricks?: boolean }) => Promise.resolve(origin?.databricks ? 'approved' : 'waitlisted');
  const emailSignup = (extra: Record<string, unknown>) => request(app).post('/register').send({ email: gmail, password: 'ValidPass123!', signupSource: 'mcp', ...extra });
  const google = (state: string) => {
    const done = jest.fn();
    return googleCallback({ query: { state } } as any, '', '', { id: 'g-1', emails: [{ value: gmail }] } as any, done).then(() => done);
  };
  beforeEach(() => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
    mockAdmitZoma.mockImplementation(capFull);
  });
  afterEach(() => { delete process.env.ZOMA_WAITLIST_ENABLED; delete process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED; });

  it('launch flag off: a .db intent is refused as an expired link for a personal email, and the same email with a plain intent still registers', async () => {
    const dbIntent = mintZomaSignupIntent({ databricks: true }); // minted while the flag was on
    delete process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED;
    const refused = await emailSignup({ signupIntent: dbIntent });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ code: 'invalid_signup_intent', message: EXPIRED_SIGNUP_LINK_MESSAGE });
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(mockCreateUser).not.toHaveBeenCalled();
    mockAdmitZoma.mockResolvedValue('approved');
    const ok = await emailSignup({ signupIntent: mintZomaSignupIntent() });
    expect(ok.status).toBe(201);
    expect(mockAdmitZoma.mock.calls).toEqual([[gmail]]);
    expect(mockCreateUser).toHaveBeenCalled();
  });

  it('email signup with a Databricks-marked intent is admitted with the Databricks origin when seats are full', async () => {
    const r = await emailSignup({ signupIntent: mintZomaSignupIntent({ databricks: true }) });
    expect(r.status).toBe(201);
    expect(mockAdmitZoma).toHaveBeenCalledWith(gmail, undefined, { databricks: true });
    expect(mockCreateUser).toHaveBeenCalled();
  });

  it('email signup with an ordinary intent is still waitlisted, and is admitted by email alone', async () => {
    const r = await emailSignup({ signupIntent: mintZomaSignupIntent() });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ code: 'waitlisted', status: 'waitlisted', message: expect.any(String) });
    expect(mockAdmitZoma.mock.calls).toEqual([[gmail]]);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('a body that merely says it is Databricks does not exempt the signup', async () => {
    const claims = { clientName: 'Databricks', client_name: 'Databricks', databricks: true, origin: { databricks: true }, signupProduct: 'zoma' };
    const r = await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', ...claims });
    expect(r.status).toBe(202);
    expect(mockAdmitZoma.mock.calls).toEqual([['ghost@unresolvable.test']]);
  });

  it('a Databricks marker bolted onto an ordinary intent is rejected by the invalid-intent guard, before admission', async () => {
    const [expiry, mac] = mintZomaSignupIntent().split('.');
    const r = await request(app).post('/register').send({ email: 'ghost@unresolvable.test', password: 'ValidPass123!', signupSource: 'mcp', signupIntent: `${expiry}.db.${mac}` });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('invalid_signup_intent');
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('is dark: with the gate off, a Databricks intent never consults admission', async () => {
    delete process.env.ZOMA_WAITLIST_ENABLED;
    const r = await emailSignup({ signupIntent: mintZomaSignupIntent({ databricks: true }) });
    expect(r.status).toBe(201);
    expect(mockAdmitZoma).not.toHaveBeenCalled();
  });

  it('Google sign-in with a Databricks-marked state is admitted with the Databricks origin when seats are full', async () => {
    const done = await google(encodeGoogleOAuthState('customer', mintZomaSignupIntent({ databricks: true })));
    expect(mockAdmitZoma).toHaveBeenCalledWith(gmail, undefined, { databricks: true });
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ userId: 'persisted-user' }));
  });

  it('Google sign-in with an ordinary Zoma state is still waitlisted, admitted by email alone', async () => {
    const done = await google(encodeGoogleOAuthState('customer', mintZomaSignupIntent()));
    expect(mockAdmitZoma.mock.calls).toEqual([[gmail]]);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'waitlisted' }), null);
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('Google sign-in with a forged Databricks marker gets neither the exemption nor a personal-email account', async () => {
    const [expiry, mac] = mintZomaSignupIntent().split('.');
    const done = await google(`customer~${expiry}.db.${mac}`);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'personal_email_not_allowed' }), null);
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('is dark for Google too: with the gate off, a Databricks state never consults admission', async () => {
    delete process.env.ZOMA_WAITLIST_ENABLED;
    const done = await google(encodeGoogleOAuthState('customer', mintZomaSignupIntent({ databricks: true })));
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ userId: 'persisted-user' }));
  });
});

describe('ENG-3226 an expired sign-up link says to restart from the app', () => {
  const { mintZomaSignupIntent } = require('../services/zomaSignupIntent');
  const gmail = 'buyer@gmail.com';
  const company = 'ghost@unresolvable.test';
  const realNow = Date.now;
  /** An intent minted an hour and a second ago: past its one-hour life. */
  const expired = (opts?: { databricks?: boolean }) => {
    const minted = realNow.call(Date) - 3601_000;
    const spy = jest.spyOn(Date, 'now').mockReturnValue(minted);
    try { return mintZomaSignupIntent(opts); } finally { spy.mockRestore(); }
  };
  const signup = (email: string, signupIntent: string) =>
    request(app).post('/register').send({ email, password: 'ValidPass123!', signupSource: 'mcp', signupIntent });
  beforeEach(() => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
    mockAdmitZoma.mockResolvedValue('approved');
  });
  afterEach(() => { delete process.env.ZOMA_WAITLIST_ENABLED; delete process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED; });

  it.each([
    ['a company email, ordinary link', company, {}],
    ['a company email, Databricks link', company, { databricks: true }],
    ['a personal email, ordinary link', gmail, {}],
    ['a personal email, Databricks link', gmail, { databricks: true }],
  ])('%s: refused with the restart message, before any lookup, seat or account', async (_label, email, opts) => {
    const r = await signup(email, expired(opts));
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: 'invalid_signup_intent', message: EXPIRED_SIGNUP_LINK_MESSAGE });
    expect(mockGetUserByEmail).not.toHaveBeenCalled();
    expect(mockAdmitZoma).not.toHaveBeenCalled();
    expect(mockCreateUser).not.toHaveBeenCalled();
  });

  it('the same email with a fresh link registers', async () => {
    const r = await signup(gmail, mintZomaSignupIntent({ databricks: true }));
    expect(r.status).toBe(201);
    expect(mockCreateUser).toHaveBeenCalled();
  });

  it('a link that expires during the user lookup is still a Zoma signup: seats full means waitlisted, no account', async () => {
    mockAdmitZoma.mockResolvedValue('waitlisted');
    const intent = mintZomaSignupIntent();
    let clock: jest.SpyInstance | undefined;
    mockGetUserByEmail.mockImplementation(async () => {
      const later = realNow.call(Date) + 3601_000; // the link is now an hour and a second old
      clock = jest.spyOn(Date, 'now').mockReturnValue(later);
      return null;
    });
    try {
      const r = await signup(gmail, intent);
      expect(r.status).toBe(202);
      expect(r.body).toMatchObject({ code: 'waitlisted' });
      expect(mockAdmitZoma.mock.calls).toEqual([[gmail]]);
      expect(mockCreateUser).not.toHaveBeenCalled();
    } finally { clock?.mockRestore(); }
  });

  it('is dark: with the gate off, an expired link with a personal email still gets the company-email refusal', async () => {
    delete process.env.ZOMA_WAITLIST_ENABLED;
    const r = await signup(gmail, expired());
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('personal_email_not_allowed');
    expect(mockCreateUser).not.toHaveBeenCalled();
  });
});
