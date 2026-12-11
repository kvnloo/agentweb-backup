/**
 * ENG-3355 (ENG-2912.x) — contract tests for Zoma report scheduling, the measurement email,
 * the shared connect-page text, and the billing-tier publish guard. Pure helpers only:
 * no Stripe, SES or DynamoDB call is made.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUsersByIds: jest.fn() } }));

import type Stripe from 'stripe';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import type { MeasurementReport } from '../mcp/zomaMeasurementReport';
import { measurementEmailBody, measurementTextForPeople } from '../mcp/zomaMeasurementEmail';
import { ZOMA_AGENT_CONTINUES } from '../mcp/zomaPageText';
import {
  FIRST_REPORT_DELAY_DAYS,
  REPORT_CADENCES,
  ZOMA_REPORT_SCHEDULE_READ_TOOL,
  ZOMA_REPORT_SCHEDULE_WRITE_TOOL,
  assertReportScheduleToolCall,
  firstReportAt,
  isReportScheduleWrite,
  measurementReportEmail,
  nextSlot,
  scheduleNoticeText,
} from '../mcp/zomaReportSchedule';
import {
  computeZomaUsageBill,
  dollars,
  isBillableResult,
  isZomaPublishWrite,
  planAllowsPublish,
  planPaymentFailed,
  planPaymentPending,
  planStateFromSubscriptions,
  usagePeriod,
} from '../mcp/zomaBilling';

const DAY = 86_400_000;

describe('report schedule cadence', () => {
  it('first report is FIRST_REPORT_DELAY_DAYS after launch, in UTC ISO', () => {
    expect(firstReportAt('2026-12-01T10:00:00.000Z')).toBe(new Date(Date.parse('2026-12-01T10:00:00.000Z') + FIRST_REPORT_DELAY_DAYS * DAY).toISOString());
  });

  it.each(Object.entries(REPORT_CADENCES))('%s advances by %d days', (cadence, days) => {
    const due = '2026-12-01T00:00:00.000Z';
    expect(nextSlot(due, cadence as keyof typeof REPORT_CADENCES, Date.parse(due))).toBe(new Date(Date.parse(due) + days * DAY).toISOString());
  });

  it('skips missed slots after an outage instead of queuing a backlog', () => {
    const due = '2026-01-01T00:00:00.000Z';
    const now = Date.parse('2026-03-01T00:00:00.000Z');
    const next = Date.parse(nextSlot(due, 'weekly', now));
    expect(next).toBeGreaterThan(now);
    expect(next - now).toBeLessThanOrEqual(7 * DAY);
    expect((next - Date.parse(due)) % (7 * DAY)).toBe(0);
  });

  it('a slot exactly at now is not returned (strictly future)', () => {
    const due = '2026-12-01T00:00:00.000Z';
    const now = Date.parse(due) + 7 * DAY;
    expect(Date.parse(nextSlot(due, 'weekly', now))).toBe(now + 7 * DAY);
  });
});

describe('report schedule tool split guard', () => {
  it('read tool refuses writes; write tool refuses GET / missing action', () => {
    expect(() => assertReportScheduleToolCall(ZOMA_REPORT_SCHEDULE_READ_TOOL, {})).not.toThrow();
    expect(() => assertReportScheduleToolCall(ZOMA_REPORT_SCHEDULE_READ_TOOL, { action: 'pause' })).toThrow(MetaToolkitRefusal);
    expect(() => assertReportScheduleToolCall(ZOMA_REPORT_SCHEDULE_WRITE_TOOL, {})).toThrow(MetaToolkitRefusal);
    expect(() => assertReportScheduleToolCall(ZOMA_REPORT_SCHEDULE_WRITE_TOOL, { action: 'GET' })).toThrow(MetaToolkitRefusal);
    expect(() => assertReportScheduleToolCall(ZOMA_REPORT_SCHEDULE_WRITE_TOOL, { action: 'stop' })).not.toThrow();
  });

  it('isReportScheduleWrite treats a missing action as GET', () => {
    expect(isReportScheduleWrite({})).toBe(false);
    expect(isReportScheduleWrite({ action: 'update' })).toBe(true);
  });

  it('notice text names the cadence and first date, and respects a kept user choice', () => {
    const base = { status: 'active' as const, cadence: 'biweekly' as const, next_report_at: '2026-12-18T00:00:00.000Z', how_to_change: '' };
    const created = scheduleNoticeText({ ...base, enrollment: 'created', industry: 'education', industry_source: 'user' });
    expect(created).toContain('biweekly');
    expect(created).toContain('2026-12-18');
    expect(created).toContain('education');
    const kept = scheduleNoticeText({ ...base, status: 'paused', enrollment: 'kept_user_choice' });
    expect(kept).toContain("paused by the user's choice");
    expect(kept).not.toContain('2026-12-18');
  });
});

const report = (over: Partial<MeasurementReport> = {}): MeasurementReport =>
  ({
    account_id: '123',
    currency: 'USD',
    date_range: { since: '2026-12-01', until: '2026-12-07' },
    conversion_event: 'offsite_conversion',
    new_account: false,
    totals: { spend: 100, impressions: 1000, clicks: 50, ctr: 5, cpc: 2, conversions: 4, roas: 1.5, crm_leads: null, cost_per_lead: null },
    campaigns: [{ id: 'c1' } as any],
    excluded_from_conversion_findings: [],
    findings: [{ type: 'no_conversions', text: 'Camp <b>A</b> got none' } as any],
    caveats: [],
    breakdowns: {},
    industryBenchmark: { line: '', industry: null, note: null } as any,
    report_url: 'https://zoma.test/r/1',
    summary: 'Spend 100 USD',
    ...over,
  }) as MeasurementReport;

describe('measurement email formatting', () => {
  it('subject carries the date range; text carries report link and unsubscribe link', () => {
    const { subject, text, html } = measurementReportEmail(report(), 'https://api.test/u?t=x&y=1');
    expect(subject).toBe('Your Zoma measurement report (2026-12-01 to 2026-12-07)');
    expect(text).toContain('Full report: https://zoma.test/r/1');
    expect(text).toContain('Stop these measurement report emails: https://api.test/u?t=x&y=1');
    expect(html).toContain('https://api.test/u?t=x&amp;y=1');
  });

  it('escapes finding text and account id in the html body', () => {
    const html = measurementEmailBody(report({ account_id: '<x>' }));
    expect(html).toContain('act_&lt;x&gt;');
    expect(html).toContain('Camp &lt;b&gt;A&lt;/b&gt; got none');
    expect(html).not.toContain('<b>A</b>');
  });

  it('no spending campaign renders the empty state only', () => {
    expect(measurementEmailBody(report({ campaigns: [] }))).toContain('No campaign spent in this window.');
  });

  it('plain text falls back to the summary when there is no industry note', () => {
    expect(measurementTextForPeople(report())).toBe('Spend 100 USD');
  });
});

describe('shared connect-page text', () => {
  it('is plain text (no markup) and tells the user how to recover', () => {
    expect(ZOMA_AGENT_CONTINUES).not.toMatch(/[<>]/);
    expect(ZOMA_AGENT_CONTINUES).toContain('Check my Zoma setup');
  });
});

describe('billing-tier guard decisions', () => {
  it('overage math floors and clamps usage', () => {
    const cfg = { includedCalls: 5000, overageCentsPerCall: 1 };
    expect(computeZomaUsageBill(-3, cfg)).toEqual({ included: 5000, used: 0, overage: 0, overageCents: 0 });
    expect(computeZomaUsageBill(5100.9, cfg)).toEqual({ included: 5000, used: 5100, overage: 100, overageCents: 100 });
    expect(dollars(5000)).toBe('$50');
    expect(dollars(150)).toBe('$1.50');
  });

  it('allows publish only for active or paid-trial plans, with distinct pending/failed reasons', () => {
    expect(planAllowsPublish({ status: 'active' })).toBe(true);
    expect(planAllowsPublish({ status: 'trialing', latestInvoicePaid: true })).toBe(true);
    expect(planAllowsPublish({ status: 'trialing' })).toBe(false);
    expect(planPaymentPending({ status: 'trialing' })).toBe(true);
    expect(planAllowsPublish({ status: 'past_due' })).toBe(false);
    expect(planPaymentFailed({ status: 'past_due' })).toBe(true);
    expect(planPaymentFailed({ status: 'unpaid' })).toBe(true);
    expect(planAllowsPublish({ status: 'none' })).toBe(false);
    expect(planPaymentPending({ status: 'none' })).toBe(false);
    expect(planPaymentFailed({ status: 'none' })).toBe(false);
  });

  it('only live-making writes are publish writes', () => {
    expect(isZomaPublishWrite('meta', { action: 'update', params: { status: 'ACTIVE' } })).toBe(true);
    expect(isZomaPublishWrite('meta', { action: 'CREATE', params: { status: 'ACTIVE' } })).toBe(false);
    expect(isZomaPublishWrite('google_ads', { status: 'ENABLED' })).toBe(true);
    expect(isZomaPublishWrite('google_ads', { status: 'PAUSED' })).toBe(false);
    expect(isZomaPublishWrite('x_ads', { action: ['ACTIVATE'] })).toBe(true);
    expect(isZomaPublishWrite('linkedin_ads', { action: { toString: 1 } })).toBe(false);
  });

  it('in-band failures are not billable, previews and verified dispatches are', () => {
    expect(isBillableResult({ success: false })).toBe(false);
    expect(isBillableResult({ success: false, status: 'PREVIEW' })).toBe(true);
    expect(isBillableResult({ success: false, verification: 'pending' })).toBe(true);
    expect(isBillableResult(null)).toBe(true);
  });

  it('picks the entitled plan over a newer unpaid trial; ignores non-Zoma subscriptions', () => {
    const sub = (o: Partial<Stripe.Subscription> & { paid?: boolean }) =>
      ({ metadata: { product: 'zoma_plan' }, items: { data: [] }, latest_invoice: { status: o.paid ? 'paid' : 'open' }, ...o }) as unknown as Stripe.Subscription;
    const state = planStateFromSubscriptions('cus_1', [
      sub({ id: 'new', status: 'trialing', created: 20 }),
      sub({ id: 'old', status: 'active', created: 10 }),
      { id: 'other', status: 'active', created: 30, metadata: {} } as unknown as Stripe.Subscription,
    ]);
    expect(state.subscriptionId).toBe('old');
    expect(planAllowsPublish(state)).toBe(true);
    expect(planStateFromSubscriptions(null, [])).toEqual({ status: 'none' });
    expect(planStateFromSubscriptions('cus_2', [sub({ id: 'x', status: 'incomplete', created: 1 })]).hadPlan).toBe(false);
  });

  it('usage period falls back to the UTC calendar month without a subscription period', () => {
    expect(usagePeriod({ status: 'none' }, Date.parse('2026-12-11T05:00:00Z'))).toEqual({ start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    expect(usagePeriod({ status: 'active', periodStart: 'a', periodEnd: 'b' }, 0)).toEqual({ start: 'a', end: 'b' });
  });
});
