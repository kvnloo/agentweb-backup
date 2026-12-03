/**
 * ENG-3234: Zoma's emails and browser pages carry the zomamcp.com look. Wording, links and the
 * pages' security headers are what they were; only Zoma surfaces use the frame.
 */
import express from 'express';
import request from 'supertest';
import { createZomaRouter } from '../routes/zoma';
import { buildPasswordResetEmail } from '../services/passwordResetEmail';
import { ZOMA_MARK_SVG, zomaEmail, zomaEmailLogoUrl, zomaMessageParts, zomaPageDocument } from '../services/zomaBrandKit';
import { measurementReportEmail } from '../mcp/zomaReportSchedule';
import { renderMeasurementReportHtml, ZOMA_MEASUREMENT_REPORT_TEMPLATE } from '../mcp/zomaMeasurementReport';
import { trialReminderEmail } from '../mcp/zomaBilling';

const NIGHT = 'bgcolor="#070b0e"';
const BUTTON = 'background-image:linear-gradient(120deg,#f7e6d4,#e4c5a8)';

const expectZomaEmail = (html: string) => {
  expect(html).toContain(NIGHT);
  expect(html).toMatch(/<img src="[^"]+\/zoma-email-logo\.png" width="185" height="41" alt="ZOMA"/);
};

const report = (over: Record<string, unknown> = {}) =>
  ({
    account_id: '111',
    currency: 'USD',
    date_range: { since: '2026-11-01', until: '2026-11-07' },
    conversion_event: 'purchase',
    new_account: false,
    totals: { spend: 1670, impressions: 73000, clicks: 1090, ctr: 1.49, cpc: 1.53, conversions: 12, roas: 1.79, crm_leads: 20, cost_per_lead: 83.5 },
    campaigns: [{}, {}],
    caveats: [{ scope: 'campaign', text: 'x' }],
    findings: [{ type: 'no_conversions', campaign_id: '1', campaign_name: 'Old <b>offer</b>', text: 'Old <b>offer</b> spent 80.00 USD.' }],
    excluded_from_conversion_findings: [{ campaign_id: '2', campaign_name: 'Brand video', reason: 'OUTCOME_ENGAGEMENT campaign with no destination URL' }],
    breakdowns: {},
    industryBenchmark: { line: 'Industry benchmark: N/A', industry: null, benchmark: 'N/A', note: 'Tell us your industry. Agent: set it with zoma_report_schedule (action SET_INDUSTRY).' },
    report_url: 'https://files.test/r?a=1&b=2',
    summary: 'Measurement report for act_111.\nIndustry benchmark: N/A\nTell us your industry. Agent: set it with zoma_report_schedule (action SET_INDUSTRY).',
    ...over,
  }) as any;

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

  it('lays the measurement report email out as figures and findings, and keeps both links, escaped', () => {
    const { html, text } = measurementReportEmail(report(), 'https://api.test/u?t=abc');
    expectZomaEmail(html);
    expect(html).toContain(BUTTON);
    expect(html).toContain('href="https://files.test/r?a=1&amp;b=2"');
    expect(html).toContain('href="https://api.test/u?t=abc"');
    expect(html).toContain('1,670.00 USD');
    expect(html).toContain('73,000');
    expect(html).toContain('Old &lt;b&gt;offer&lt;/b&gt; spent 80.00 USD.');
    expect(html).not.toContain('<b>offer</b>');
    expect(html).toContain('Engagement campaign with no destination URL');
    // A person reads this email: no tool names or agent instructions in either part.
    expect(html + text).not.toMatch(/zoma_|SET_INDUSTRY|Agent:/);
    expect(text).toContain('Tell your agent which industry you are in');
    expect(text).toContain('Full report: https://files.test/r?a=1&b=2');
  });

  it("puts Meta's objective codes in words in the plain-text part too", () => {
    const r = report({
      summary: 'Measurement report for act_111.\n• Not judged on conversions: Brand video (OUTCOME_ENGAGEMENT campaign with no destination URL)\nIndustry benchmark: N/A\nTell us your industry. Agent: set it with zoma_report_schedule (action SET_INDUSTRY).',
    });
    const { text } = measurementReportEmail(r, 'https://api.test/u');
    expect(text).toContain('Not judged on conversions: Brand video (Engagement campaign with no destination URL)');
    expect(text).not.toMatch(/OUTCOME_|zoma_report_schedule/);
    expect(r.summary).toContain('OUTCOME_ENGAGEMENT');
  });

  it('shows a published industry comparison as the report words it, with its source linked', () => {
    const line = 'vs. industry (education): your CPA 33.00 USD vs 40.00 USD benchmark CPA (source: LocaliQ, 2025, https://localiq.com/b/)';
    const { html } = measurementReportEmail(report({ industryBenchmark: { line, industry: 'education', note: null } }), 'https://api.test/u');
    expect(html).toContain('vs. industry (education): your CPA 33.00 USD');
    expect(html).toContain('<a href="https://localiq.com/b/"');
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

  it('sets the "what to do next" line apart, escaped', () => {
    expect(zomaMessageParts('Connected <acme>.\n\nYou can now go back to your agent.')).toEqual({
      body: '<p>Connected &lt;acme&gt;.</p>',
      next: '<p class="next">You can now go back to your agent.</p>',
    });
    expect(zomaMessageParts('One line.')).toEqual({ body: '<p>One line.</p>', next: '' });
  });

  it('escapes the page title', () => {
    expect(zomaPageDocument('<x>', '')).toContain('<title>&lt;x&gt;</title>');
    expect(zomaPageDocument('<x>', '')).toContain('<h1>&lt;x&gt;</h1>');
  });

  it('keeps tool names and agent instructions off the full report page a person opens', () => {
    const html = renderMeasurementReportHtml(report({ campaigns: [], findings: [], caveats: [] }));
    expect(html).toContain('Industry benchmark: N/A');
    expect(html).toContain('Tell your agent which industry you are in');
    expect(html).toContain('Engagement campaign with no destination URL');
    expect(html).not.toMatch(/zoma_|SET_INDUSTRY|Agent:|OUTCOME_/);
  });

  it('puts the mark on the measurement report page', () => {
    expect(ZOMA_MEASUREMENT_REPORT_TEMPLATE).toContain(`<div class="brandbar">${ZOMA_MARK_SVG}<span>Zoma</span></div>`);
    expect(ZOMA_MEASUREMENT_REPORT_TEMPLATE).not.toContain('#2563EB');
  });
});
