/**
 * ENG-3234 review fix: inviting a Zoma waitlist applicant sends a Zoma invitation (subject,
 * sender, body, link). Waitlist-form (AgentWeb/Emma) applicants keep the AgentWeb invitation,
 * byte-identical.
 */
import crypto from 'crypto';
import request from 'supertest';
import express from 'express';

const sendEmail = jest.fn().mockResolvedValue({ id: 'm1' });
jest.mock('../services/resendService', () => ({ resendService: { sendEmail } }));

describe('emailService invitation content (ENG-3234)', () => {
  const { emailService, ZOMA_FROM } = jest.requireActual('../services/emailService');
  beforeEach(() => {
    sendEmail.mockClear();
    process.env.CUSTOMER_FRONTEND_URL = 'https://app.example.test';
  });

  it('Emma/AgentWeb invitation is byte-identical to before', async () => {
    await emailService.sendInvitation('a+b@example.com');
    const o = sendEmail.mock.calls[0][0];
    expect(o).toMatchObject({
      from: 'AgentWeb <hi@updates.agentweb.pro>',
      replyTo: 'support@agentweb.pro',
      to: 'a+b@example.com',
      subject: 'Welcome to AgentWeb - Your Invitation',
    });
    // sha256 of the html captured from the pre-change sendInvitation, same inputs.
    expect(crypto.createHash('sha256').update(o.html).digest('hex')).toBe('edf7cec6695df701b487f87f75c92b0d6e966e2cb162e27565625f9cb3d7b187');
  });

  it('Zoma invitation: Zoma sender, subject, body and setup link — no AgentWeb/Emma branding', async () => {
    await emailService.sendZomaInvitation('z@example.com');
    const o = sendEmail.mock.calls[0][0];
    expect(o.from).toBe(ZOMA_FROM);
    expect(o.from).toMatch(/^Zoma </);
    expect(o.to).toBe('z@example.com');
    expect(o.subject).toMatch(/Zoma/);
    for (const body of [o.subject, o.html, o.text]) {
      expect(body).not.toMatch(/AgentWeb|Emma/);
      expect(body).not.toContain('/register');
    }
    expect(o.html).toContain('href="https://zomamcp.com"');
    expect(o.text).toContain('https://zomamcp.com');
    expect(o.html + o.text).not.toContain('docs.agentweb.pro');
    expect(o.html).toContain('The Zoma Team');
  });
});

describe('admin waitlist invite picks the brand by applicant (ENG-3234)', () => {
  const getByEmail = jest.fn();
  const getUserByEmail = jest.fn().mockResolvedValue(undefined);
  const sendInvitation = jest.fn().mockResolvedValue(undefined);
  const sendZomaInvitation = jest.fn().mockResolvedValue(undefined);
  let app: express.Express;

  beforeAll(() => {
    jest.doMock('../services/db', () => ({ userDb: { getUserByEmail, updateUser: jest.fn() } }));
    jest.doMock('../services/emailService', () => ({ emailService: { sendInvitation, sendZomaInvitation, sendWelcomeEmail: jest.fn() } }));
    jest.doMock('../services/waitlistDb', () => ({ waitlistDb: { getByEmail, updateStatus: jest.fn().mockResolvedValue({}) } }));
    jest.doMock('../services/zomaAdmission', () => ({
      ...jest.requireActual('../services/zomaAdmission'),
      applyZomaWaitlistDecision: jest.fn().mockResolvedValue(null),
    }));
    jest.doMock('../services/subscriptionService', () => ({ DEFAULT_PAGES: ['/'], getTierConfig: jest.fn() }));
    jest.doMock('../middleware/auth', () => ({
      authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'admin', isAdmin: true }; next(); },
      isAdmin: (_req: any, _res: any, next: any) => next(),
    }));
    const adminRoutes = require('../routes/admin').default;
    app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
  });
  beforeEach(() => {
    sendInvitation.mockClear();
    sendZomaInvitation.mockClear();
  });

  const zomaRow = { email: 'z@example.com', joinedAt: '2026-12-01T00:00:00Z', zomaStatus: 'waitlisted' };
  const formRow = { email: 'f@example.com', joinedAt: '2026-12-01T00:00:00Z', status: 'pending', requestReport: false, useCaseCategories: [] };

  it('Invite on a Zoma-signup row sends the Zoma invitation', async () => {
    getByEmail.mockResolvedValue(zomaRow);
    const res = await request(app).put('/api/admin/waitlist/z@example.com/status').send({ status: 'invited' });
    expect(res.status).toBe(200);
    expect(sendZomaInvitation).toHaveBeenCalledWith('z@example.com');
    expect(sendInvitation).not.toHaveBeenCalled();
  });

  it('Invite on a waitlist-form row sends the AgentWeb invitation, even once the Zoma gate marked it', async () => {
    for (const row of [formRow, { ...formRow, zomaStatus: 'waitlisted' }]) {
      sendInvitation.mockClear();
      getByEmail.mockResolvedValue(row);
      await request(app).put('/api/admin/waitlist/f@example.com/status').send({ status: 'invited' });
      expect(sendInvitation).toHaveBeenCalledWith('f@example.com');
    }
    expect(sendZomaInvitation).not.toHaveBeenCalled();
  });

  it('Resend uses the same split', async () => {
    getByEmail.mockResolvedValue({ ...zomaRow, status: 'invited', zomaStatus: 'approved' });
    await request(app).post('/api/admin/waitlist/resend-invitation').send({ email: 'z@example.com' });
    expect(sendZomaInvitation).toHaveBeenCalledWith('z@example.com');

    getByEmail.mockResolvedValue({ ...formRow, status: 'invited' });
    await request(app).post('/api/admin/waitlist/resend-invitation').send({ email: 'f@example.com' });
    expect(sendInvitation).toHaveBeenCalledWith('f@example.com');
  });
});
