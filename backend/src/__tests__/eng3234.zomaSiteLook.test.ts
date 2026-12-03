/**
 * ENG-3234: Zoma's emails and browser pages carry the zomamcp.com look. Wording, links and the
 * pages' security headers are what they were; only Zoma surfaces use the frame.
 */
import express from 'express';
import request from 'supertest';
import { createZomaRouter } from '../routes/zoma';
import { buildPasswordResetEmail } from '../services/passwordResetEmail';
import { ZOMA_MARK_SVG, zomaEmail, zomaEmailLogoUrl, zomaPageDocument } from '../services/zomaBrandKit';
import { measurementReportEmail } from '../mcp/zomaReportSchedule';
import { ZOMA_MEASUREMENT_REPORT_TEMPLATE } from '../mcp/zomaMeasurementReport';
import { trialReminderEmail } from '../mcp/zomaBilling';

const NIGHT = 'bgcolor="#070b0e"';
const BUTTON = 'background-image:linear-gradient(120deg,#f7e6d4,#e4c5a8)';

const expectZomaEmail = (html: string) => {
  expect(html).toContain(NIGHT);
  expect(html).toMatch(/<img src="[^"]+\/zoma-email-logo\.png" width="185" height="41" alt="ZOMA"/);
};

describe('ENG-3234 Zoma emails', () => {
  const saved = process.env.CUSTOMER_FRONTEND_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.CUSTOMER_FRONTEND_URL;
    else process.env.CUSTOMER_FRONTEND_URL = saved;
  });

  it('takes the logo from the customer portal the emails link to', () => {
    delete process.env.CUSTOMER_FRONTEND_URL;
    expect(zomaEmailLogoUrl()).toBe('https://app.agentweb.pro/zoma-email-logo.png');
    process.env.CUSTOMER_FRONTEND_URL = 'http://portal.test:5174/';
    expect(zomaEmail('<p>x</p>')).toContain('src="http://portal.test:5174/zoma-email-logo.png"');
  });

  it('frames the Zoma reset email and leaves the AgentWeb one without it', () => {
    const zoma = buildPasswordResetEmail({ frontendUrl: 'http://portal.test', resetToken: 'tok', brand: 'zoma' });
    expectZomaEmail(zoma.html);
    expect(zoma.html).toContain(BUTTON);
    expect(zoma.html).toContain('href="http://portal.test/reset-password?token=tok&product=zoma"');
    expect(zoma.html).toContain('This link will expire in 1 hour for security reasons.');
    expect(zoma.html).not.toContain('#6F3DFD');
    const agentweb = buildPasswordResetEmail({ frontendUrl: 'http://portal.test', resetToken: 'tok', brand: 'agentweb' });
    expect(agentweb.html).not.toContain('zoma-email-logo');
    expect(agentweb.html).not.toContain(NIGHT);
  });

  it('frames the measurement report email and keeps both links, escaped', () => {
    const { html } = measurementReportEmail(
      { summary: 'Spend <b>10</b>', report_url: 'https://files.test/r?a=1&b=2', date_range: { since: '2026-11-01', until: '2026-11-07' } } as any,
      'https://api.test/u?t=abc',
    );
    expectZomaEmail(html);
    expect(html).toContain(BUTTON);
    expect(html).toContain('href="https://files.test/r?a=1&amp;b=2"');
    expect(html).toContain('href="https://api.test/u?t=abc"');
    expect(html).toContain('Spend &lt;b&gt;10&lt;/b&gt;');
  });

  it('frames the trial reminder with the same wording and a clickable cancel link', () => {
    const mail = trialReminderEmail({
      usage: { toolCalls: 12, writes: { total: 2, confirmed: 2 }, recentWrites: [] } as any,
      trialEnd: '2026-12-10T00:00:00.000Z',
      cfg: { planCents: 5000, includedCalls: 5000, overageCentsPerCall: 1, billingPortalUrl: 'https://billing.test/p/session' } as any,
    });
    expectZomaEmail(mail.html);
    expect(mail.html).toContain('Your Zoma trial ends on 2026-12-10 (UTC).');
    expect(mail.html).toMatch(/<a href="https:\/\/billing\.test\/p\/session"[^>]*>https:\/\/billing\.test\/p\/session<\/a>/);
    expect(mail.text).toContain('To cancel before you are charged: https://billing.test/p/session');
  });
});

describe('ENG-3234 Zoma browser pages', () => {
  it('serves the connect page in the Zoma frame under the same content policy', async () => {
    const app = express();
    app.use('/api/zoma', createZomaRouter());
    const res = await request(app).get('/api/zoma/activate');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
    expect(res.text).toContain(`<div class="brand">${ZOMA_MARK_SVG}<span>Zoma</span></div><h1>Set up Zoma</h1>`);
    expect(res.text).toContain('background:#0e151a');
    // The policy loads nothing from anywhere, so the page must not ask for anything.
    expect(res.text).not.toMatch(/<img|<script|<link|@import|url\((?!#)/i);
  });

  it('escapes the page title', () => {
    expect(zomaPageDocument('<x>', '')).toContain('<title>&lt;x&gt;</title>');
    expect(zomaPageDocument('<x>', '')).toContain('<h1>&lt;x&gt;</h1>');
  });

  it('puts the mark on the measurement report page', () => {
    expect(ZOMA_MEASUREMENT_REPORT_TEMPLATE).toContain(`<div class="brandbar">${ZOMA_MARK_SVG}<span>Zoma</span></div>`);
    expect(ZOMA_MEASUREMENT_REPORT_TEMPLATE).not.toContain('#2563EB');
  });
});
