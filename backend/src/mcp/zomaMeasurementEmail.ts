/**
 * ENG-3234: the measurement report email, laid out for a person. The report's `summary` is written for
 * the agent (one line per fact, with tool names); the email shows the same figures and findings as
 * tiles and short blocks, and says what to ask the agent in plain words.
 */
import { ZOMA_COLORS as C, ZOMA_DISPLAY_FONT, ZOMA_EMAIL_STYLE as Z, zomaStatGrid, type ZomaStat } from '../services/zomaBrandKit';
import {
  INDUSTRY_BENCHMARK_NA_LINE,
  NEW_DELIVERY_CAVEAT,
  NEW_DELIVERY_DAYS,
  type FindingType,
  type MeasurementIndustryBenchmark,
  type MeasurementReport,
} from './zomaMeasurementReport';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const whole = (v: number) => v.toLocaleString('en-US');
const decimal = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function dateRange({ since, until }: MeasurementReport['date_range']): string {
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return since.slice(0, 4) === until.slice(0, 4) ? `${day(since)} to ${day(until)}, ${until.slice(0, 4)}` : `${since} to ${until}`;
}

const FINDING_STYLE: Record<FindingType, { label: string; color: string }> = {
  no_conversions: { label: 'No conversions', color: C.bad },
  lowest_cost_per_conversion: { label: 'Doing best', color: C.good },
  highest_cost_per_conversion: { label: 'Needs a look', color: C.sandDark },
};

/** What the email says about the industry comparison, or undefined when the report's own line is fit to show. */
export function industryNoteForPeople(ib: MeasurementIndustryBenchmark | undefined): string | undefined {
  if (ib?.line !== INDUSTRY_BENCHMARK_NA_LINE) return undefined;
  return ib.industry
    ? `There is no published benchmark for the ${ib.industry.replace(/_/g, ' ')} industry and this kind of conversion yet. If that is not your industry, tell your agent.`
    : 'Not set up yet. Tell your agent which industry you are in, and Zoma will compare your cost per conversion with it.';
}

/** The plain-text part: the report summary, with the agent's instructions about the industry put in people's words. */
export function measurementTextForPeople(report: MeasurementReport): string {
  const ib = report.industryBenchmark;
  const note = industryNoteForPeople(ib);
  if (!note) return report.summary;
  return report.summary.replace([ib.line, ib.note].filter(Boolean).join('\n'), `Industry comparison: ${note}`);
}

const sectionHeading = (text: string) =>
  `<h3 style="margin:24px 0 8px;font-family:${ZOMA_DISPLAY_FONT};font-size:16px;font-weight:600;color:${C.ink}">${text}</h3>`;

const block = (color: string, label: string, bodyHtml: string) =>
  `<div style="margin:0 0 8px;padding:11px 14px;background:${C.tile};border-left:3px solid ${color};border-radius:0 9px 9px 0">` +
  `<div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${color}">${label}</div>` +
  `<div style="font-size:14px;color:${C.ink}">${bodyHtml}</div></div>`;

function totalsHtml(report: MeasurementReport): string {
  const t = report.totals;
  const money = (v: number | null) => (v === null ? '—' : `${decimal(v)}${report.currency ? ` ${report.currency}` : ''}`);
  const detail = (text: string) => `<div style="font-size:12px;color:${C.inkSoft}">${escapeHtml(text)}</div>`;
  const stats: ZomaStat[] = [
    { label: 'Spend', value: money(t.spend) },
    { label: 'Conversions', value: whole(t.conversions), detailHtml: report.conversion_event ? detail(report.conversion_event.replace(/_/g, ' ')) : '' },
    { label: 'Return on ad spend', value: t.roas === null ? '—' : `${t.roas}x` },
    { label: 'Impressions', value: whole(t.impressions) },
    { label: 'Clicks', value: whole(t.clicks), detailHtml: t.cpc === null ? '' : detail(`${money(t.cpc)} each`) },
    t.crm_leads === null
      ? { label: 'Click rate', value: t.ctr === null ? '—' : `${t.ctr}%` }
      : { label: 'CRM leads', value: whole(t.crm_leads), detailHtml: t.cost_per_lead === null ? '' : detail(`${money(t.cost_per_lead)} per lead`) },
  ];
  return zomaStatGrid(stats, 3);
}

/** Meta's objective codes, in words. */
const plainReason = (reason: string) =>
  reason.replace(/\b(?:OUTCOME_([A-Z_]+)|LINK_CLICKS)\b/g, (code, outcome) => (outcome ?? code).toLowerCase().replace(/_/g, ' ')).replace(/^[a-z]/, (c) => c.toUpperCase());

function industryHtml(report: MeasurementReport): string {
  // A new account has no comparison, and the early-numbers note above already says why.
  if (report.new_account || !report.industryBenchmark) return '';
  const text = industryNoteForPeople(report.industryBenchmark) ?? report.industryBenchmark.line;
  const linked = escapeHtml(text).replace(/https:\/\/[^\s)]+/g, (url) => `<a href="${url}" style="${Z.longLink}">${url}</a>`);
  return sectionHeading('Against your industry') + `<p style="margin:0;font-size:14px;color:${C.inkSoft}">${linked}</p>`;
}

/** Everything between the heading and the button. */
export function measurementEmailBody(report: MeasurementReport): string {
  const subtitle = `<div style="margin:0 0 14px;font-size:13px;color:${C.inkSoft}">${
    report.account_id ? `Meta ad account act_${escapeHtml(report.account_id)} &middot; ` : ''
  }${escapeHtml(dateRange(report.date_range))}</div>`;
  if (!report.campaigns?.length) return `${subtitle}<p style="${Z.paragraph}">No campaign spent in this window.</p>`;

  const early = report.caveats.length
    ? block(
        C.slate,
        'Early numbers',
        escapeHtml(
          `${report.new_account ? 'This ad account' : `${report.caveats.length} campaign${report.caveats.length === 1 ? '' : 's'}`} started delivering in the last ${NEW_DELIVERY_DAYS} days. ` +
            NEW_DELIVERY_CAVEAT.replace(/^New account\/campaign: /, '').replace(/^[a-z]/, (c) => c.toUpperCase()),
        ),
      )
    : '';
  const findings = report.findings.length
    ? sectionHeading('What stands out') + report.findings.map((f) => block(FINDING_STYLE[f.type].color, FINDING_STYLE[f.type].label, escapeHtml(f.text))).join('')
    : '';
  const excluded = report.excluded_from_conversion_findings.length
    ? sectionHeading('Not judged on conversions') +
      report.excluded_from_conversion_findings
        .map((e) => `<p style="margin:0 0 8px;font-size:14px;color:${C.inkSoft}"><b style="color:${C.ink}">${escapeHtml(e.campaign_name)}</b><br>${escapeHtml(plainReason(e.reason))}</p>`)
        .join('')
    : '';
  const spending = `<p style="margin:0 0 4px;font-size:14px;color:${C.inkSoft}">${report.campaigns.length} campaign${report.campaigns.length === 1 ? '' : 's'} spent in this period.</p>`;
  return subtitle + spending + totalsHtml(report) + (early ? `<div style="margin-top:14px">${early}</div>` : '') + findings + excluded + industryHtml(report);
}
