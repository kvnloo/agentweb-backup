/**
 * ENG-3352 (ENG-2912.u) — contract for Zoma tool guidance (zomaUseWhen), next-step hints
 * (zomaNextStep) and the ads-experience helpers (zomaAdsExperience). Pure: no Meta/Google calls,
 * no database writes (the store is never invoked here).
 */
delete process.env.ZOMA_GOOGLE_ENABLED;
delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;

// Transitively imported (zomaNextStep -> zomaReportSchedule -> ...); any call into it fails the test.
jest.mock('../services/db', () =>
  new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === '__esModule'
          ? false
          : new Proxy(() => undefined, {
              get: () => () => {
                throw new Error(`database touched by pure guidance helper: ${String(prop)}`);
              },
              apply: () => {
                throw new Error(`database touched by pure guidance helper: ${String(prop)}`);
              },
            }),
    },
  ),
);

import { ZOMA_USE_WHEN, withUseWhen } from '../mcp/zomaUseWhen';
import { zomaNextStep, zomaErrorNextStep, toZomaVoice, ZOMA_WAIT_AFTER_LINK } from '../mcp/zomaNextStep';
import {
  ZOMA_ADS_EXPERIENCE_VALUES,
  ZOMA_NOT_INTERESTED_MESSAGE,
  ZOMA_WELCOME,
  ZOMA_ADS_EXPERIENCE_QUESTION,
  parseZomaAdsExperience,
  isNotInterested,
  zomaLeadClassification,
  zomaAdsExperienceOptions,
  zomaNewToAdsSteps,
  adsExperienceQuestionText,
  newToAdsGuideText,
} from '../mcp/zomaAdsExperience';

const SETUP = /Call zoma_status/;

describe('zomaUseWhen guidance', () => {
  it('every lead-in is a non-empty, plain sentence fragment without trailing period', () => {
    for (const [name, lead] of Object.entries(ZOMA_USE_WHEN)) {
      expect(name).toMatch(/^[a-z0-9_]+$/);
      expect(lead.trim().length).toBeGreaterThan(10);
      expect(lead.endsWith('.')).toBe(false);
      expect(lead).not.toMatch(/Emma|agentweb/i);
    }
  });

  it('prefixes known tools deterministically and keeps the original description verbatim', () => {
    const desc = 'PREVIEW first; confirm=true with preview_token.';
    const tools = [{ name: 'meta_ads_write', description: desc, extra: 1 }];
    const a = withUseWhen(tools);
    const b = withUseWhen(tools);
    expect(a).toEqual(b);
    expect(a[0].description).toBe(`Use when the user ${ZOMA_USE_WHEN.meta_ads_write}. ${desc}`);
    expect(a[0].extra).toBe(1);
    expect(tools[0].description).toBe(desc); // input not mutated
  });

  it('passes through unknown, nameless or description-less tools unchanged', () => {
    const odd: any[] = [{ name: 'not_a_zoma_tool', description: 'x' }, { description: 'y' }, { name: 'meta_ads_read' }, { name: 'meta_ads_read', description: 42 }];
    const out = withUseWhen(odd);
    out.forEach((t, i) => expect(t).toBe(odd[i]));
    expect(withUseWhen([])).toEqual([]);
  });
});

describe('zomaNextStep — connected (success) states', () => {
  it('returns null when the response carries its own next step', () => {
    expect(zomaNextStep('zoma_status', {}, { summary: 'x' })).toBeNull();
    expect(zomaNextStep('meta_ads_read', {}, { next_step: 'do it' })).toBeNull();
    expect(zomaNextStep('meta_ads_read', {}, { ads_experience: 'not_interested' })).toBeNull();
    expect(zomaNextStep('meta_ads_read', {}, { summary: ZOMA_NOT_INTERESTED_MESSAGE })).toBeNull();
  });

  it('preview, verification and confirm paths', () => {
    expect(zomaNextStep('meta_ads_write', {}, { preview_token: 't' })).toMatch(/confirm=true and this preview_token/);
    expect(zomaNextStep('meta_ads_write', {}, { verification: 'CONFIRMED' })).toMatch(/^Done and verified/);
    expect(zomaNextStep('meta_ads_write', {}, { verification: 'PENDING' })).toMatch(/not confirmed \(PENDING\)/);
    expect(zomaNextStep('meta_ads_write', { confirm: true }, {})).toMatch(/Read the object back/);
  });

  it('Databricks callers are offered previewed changes plus the approval step; others previewed changes', () => {
    expect(zomaNextStep('zoma_ads_report', {}, {}, { databricks: true })).toMatch(/Changes are available too; changes to campaigns, ad sets, ads, budgets and audiences are previewed before they run.*approval_url/);
    expect(zomaNextStep('zoma_ads_report', {}, {})).toMatch(/Changes are available too; changes to campaigns, ad sets, ads, budgets and audiences are previewed before they run/);
    expect(zomaNextStep('zoma_ads_report', {}, {})).not.toMatch(/approval_url/);
  });

  it('tool-family follow-ups', () => {
    expect(zomaNextStep('google_ads_read', {}, {})).toMatch(/call_google_ads_reporting_api/);
    expect(zomaNextStep('x_ads_read', {}, {})).toMatch(/x_ads_read/);
    expect(zomaNextStep('zoma_usage', {}, {})).toMatch(/zoma_ads_report/);
  });

  it('missing / odd result shapes do not throw and still return a string', () => {
    for (const r of [undefined, null, 'text', 5, [], { success: false }]) {
      expect(() => zomaNextStep('meta_ads_read', undefined, r)).not.toThrow();
      expect(typeof zomaNextStep('meta_ads_read', undefined, r)).toBe('string');
    }
  });
});

describe('zomaErrorNextStep — unconnected / partial-setup states', () => {
  it('connection problems route to zoma_status', () => {
    expect(zomaErrorNextStep('Meta is not connected')).toMatch(SETUP);
    expect(zomaErrorNextStep('Error validating access token: session has expired')).toMatch(SETUP);
    expect(zomaErrorNextStep('(#200) requires ads_management permission')).toMatch(SETUP);
  });

  it('Meta validation vs permission refusals', () => {
    expect(zomaErrorNextStep('(#100) Invalid parameter')).toMatch(/Meta rejected a value/);
    expect(zomaErrorNextStep('(#100) Invalid parameter', { databricks: true })).toBe(zomaErrorNextStep('(#100) Invalid parameter'));
    expect(zomaErrorNextStep('(#200) Requires business_management permission')).toMatch(/permission on its side/);
  });

  it('browser-step links append the wait instruction once', () => {
    const step = zomaErrorNextStep('Reconnect: https://www.facebook.com/v21.0/dialog/oauth?x=1');
    expect(step).toContain(ZOMA_WAIT_AFTER_LINK);
    expect(step.split(ZOMA_WAIT_AFTER_LINK).length).toBe(2);
  });

  it('empty / unrecognised messages fall back to a generic actionable step', () => {
    expect(zomaErrorNextStep('')).toMatch(/Fix what the error above names/);
    expect(zomaErrorNextStep('something odd')).toMatch(/Fix what the error above names/);
  });

  it('toZomaVoice never sends users to the Emma settings screen', () => {
    expect(toZomaVoice('Reconnect under Settings -> Connected accounts.')).not.toMatch(/Settings/);
    expect(toZomaVoice('plain')).toBe('plain');
  });
});

describe('zomaAdsExperience helpers', () => {
  it('parses only the known values', () => {
    for (const v of ZOMA_ADS_EXPERIENCE_VALUES) expect(parseZomaAdsExperience(v)).toBe(v);
    for (const v of [undefined, null, '', 'RUNS_ADS', 1, {}, ['runs_ads']]) expect(parseZomaAdsExperience(v)).toBeNull();
  });

  it('classifies pals vs prospects', () => {
    expect(isNotInterested('not_interested')).toBe(true);
    expect(zomaLeadClassification('not_interested')).toBe('pal');
    expect(zomaLeadClassification(undefined)).toBe('prospect');
    expect(zomaLeadClassification('runs_ads')).toBe('prospect');
  });

  it('options name platforms only while enabled', () => {
    expect(zomaAdsExperienceOptions(false, false)[0].label).toBe('I already run ads / use the Meta MCP');
    expect(zomaAdsExperienceOptions(true, false)[0].label).toBe('I already run ads / use the Meta or Google MCP');
    expect(zomaAdsExperienceOptions(true, true)[0].label).toBe('I already run ads / use the Meta, Google or LinkedIn MCP');
    expect(zomaAdsExperienceOptions(false, false).map((o) => o.value)).toEqual([...ZOMA_ADS_EXPERIENCE_VALUES]);
  });

  it('new-to-ads steps include Google/LinkedIn only when enabled and never link the Emma app', () => {
    const meta = zomaNewToAdsSteps(false, false);
    const all = zomaNewToAdsSteps(true, true);
    expect(meta.some((s) => /Google/.test(s))).toBe(false);
    expect(all.some((s) => s.startsWith('Google (optional)'))).toBe(true);
    expect(all.some((s) => s.startsWith('LinkedIn (optional)'))).toBe(true);
    expect(meta[meta.length - 1]).toMatch(/^Then connect that ad account/);
    expect(all[all.length - 1]).toMatch(/^Then connect those ad accounts/);
    for (const s of all) expect(s).not.toMatch(/agentweb\.pro|Emma/i);
  });

  it('agent-facing text is deterministic and well-formed', () => {
    const q = adsExperienceQuestionText('zoma_status ads_experience=<value>');
    expect(q.startsWith(ZOMA_WELCOME)).toBe(true);
    expect(q).toContain(ZOMA_ADS_EXPERIENCE_QUESTION);
    for (const v of ZOMA_ADS_EXPERIENCE_VALUES) expect(q).toContain(`→ ${v}`);
    expect(q).toBe(adsExperienceQuestionText('zoma_status ads_experience=<value>'));
    expect(newToAdsGuideText().split('\n')[1]).toMatch(/^ {2}1\. Meta:/);
  });
});
