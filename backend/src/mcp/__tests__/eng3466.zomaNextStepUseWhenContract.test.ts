/**
 * ENG-3466 (child of ENG-2912): contract tests for zomaNextStep.ts and zomaUseWhen.ts.
 *
 * Pure: no network, no database (the db module is replaced by a proxy that throws if touched).
 * eng3352 pins one example per broad class. This suite pins which class wins when a message
 * matches more than one, every tool-family follow-up, and the edges of the lead-in helpers.
 * Classes are recognised by a short marker phrase, not the whole sentence, so wording can
 * change without touching these tests as long as each class stays distinguishable.
 */
// Transitively imported (zomaNextStep -> zomaReportSchedule -> ...); any call into it fails the test.
jest.mock('../../services/db', () =>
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

import { zomaNextStep, zomaErrorNextStep, toZomaVoice, ZOMA_WAIT_AFTER_LINK } from '../zomaNextStep';
import { ZOMA_USE_WHEN, zomaUseWhen, withUseWhen } from '../zomaUseWhen';
import { zomaUnavailableToolMessage } from '../zomaUnavailableTools';
import { metaCatalogReconnectMessage } from '../zomaCatalogAccess';
import { ZOMA_NOT_INTERESTED_MESSAGE } from '../zomaAdsExperience';

const GOOGLE_FLAG = 'ZOMA_GOOGLE_ENABLED';
const X_MEDIA_FLAG = 'ZOMA_X_ADS_MEDIA_ENABLED';
const savedEnv = { google: process.env[GOOGLE_FLAG], xMedia: process.env[X_MEDIA_FLAG] };

beforeEach(() => {
  delete process.env[GOOGLE_FLAG];
  delete process.env[X_MEDIA_FLAG];
});
afterAll(() => {
  for (const [key, value] of [[GOOGLE_FLAG, savedEnv.google], [X_MEDIA_FLAG, savedEnv.xMedia]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** One marker per next-step class. */
const CLASS = {
  unavailable: /not available in Zoma yet/,
  assetAccess: /whoever manages this ad account/,
  catalogReconnect: /approve product catalog access/,
  databricksRefusal: /not available from Databricks yet/,
  linkedInWhichAccount: /which LinkedIn ad account/,
  whichAccount: /^Ask the user which account to use/,
  rateLimited: /retry_after_seconds/,
  linkedInNotEnabled: /has not enabled this ad account for the Zoma app/,
  linkedInChangesNotYet: /Standard-tier approval/,
  linkedInReconnect: /LinkedIn Ads connection needs to be reconnected/,
  planNeeded: /managed outside this chat/,
  freshPreview: /fresh PREVIEW/,
  metaBilling: /billing_hub/,
  zomaPayment: /how to add a payment method/,
  readOnly: /^Use a read tool here/,
  setup: /^Call zoma_status: it returns the exact fix/,
  metaFix: /preview the corrected call again/,
  metaFixDatabricks: /retry the corrected call \(a change is previewed again first\)/,
  metaPermission: /^Meta refused this for a permission on its side/,
  other: /^Fix what the error above names/,
} as const;
type ClassName = keyof typeof CLASS;

function classesOf(step: string): ClassName[] {
  return (Object.keys(CLASS) as ClassName[]).filter((name) => CLASS[name].test(step));
}

const CATALOG_UNAVAILABLE = zomaUnavailableToolMessage('meta_list_catalogs') as string;
const AD_LIBRARY_UNAVAILABLE = zomaUnavailableToolMessage('ads_library_search') as string;
const CATALOG_RECONNECT = metaCatalogReconnectMessage('https://app.example/api/zoma/reconnect?x=1');
const ASSET_ACCESS = 'The ad account itself has not granted this person access.';

describe('ENG-3466 zomaErrorNextStep: one class per message', () => {
  it('the fixtures taken from sibling modules are real refusals', () => {
    expect(typeof CATALOG_UNAVAILABLE).toBe('string');
    expect(typeof AD_LIBRARY_UNAVAILABLE).toBe('string');
    expect(CATALOG_RECONNECT).toContain('https://app.example/api/zoma/reconnect');
  });

  const cases: Array<[string, string, ClassName]> = [
    ['catalog tool not available', CATALOG_UNAVAILABLE, 'unavailable'],
    ['Ad Library not available', AD_LIBRARY_UNAVAILABLE, 'unavailable'],
    ['ad account never shared', ASSET_ACCESS, 'assetAccess'],
    ['catalog permissions not granted', CATALOG_RECONNECT, 'catalogReconnect'],
    ['several LinkedIn accounts', 'Multiple LinkedIn Ads accounts are connected.', 'linkedInWhichAccount'],
    ['several Meta accounts', 'Multiple Meta ad accounts are connected.', 'whichAccount'],
    ['several Google accounts', 'Multiple Google Ads accounts are connected.', 'whichAccount'],
    ['LinkedIn app rate limit', 'LinkedIn is rate limiting this app.', 'rateLimited'],
    ['our LinkedIn rate limit', 'Too many LinkedIn Ads calls.', 'rateLimited'],
    ['LinkedIn write access off', 'LinkedIn write access is not enabled for this account.', 'linkedInNotEnabled'],
    ['LinkedIn app not enabled', 'LinkedIn has not enabled the Zoma app for this account.', 'linkedInNotEnabled'],
    ['LinkedIn changes not live', 'LinkedIn Ads changes are not available yet.', 'linkedInChangesNotYet'],
    ['LinkedIn needs reconnect', 'Your LinkedIn Ads account needs to be reconnected.', 'linkedInReconnect'],
    ['LinkedIn connection expired', 'The connection has expired or was revoked.', 'linkedInReconnect'],
    ['no Zoma plan (ChatGPT wording)', 'This change needs an active Zoma plan.', 'planNeeded'],
    ['stale preview token', 'The preview_token does not match this request.', 'freshPreview'],
    ['asked for a PREVIEW first', 'Call without confirm to get a PREVIEW.', 'freshPreview'],
    ['Meta ad account has no card', 'No Payment Method: add one to run ads.', 'metaBilling'],
    ['Meta billing centre', 'Go to the Billing and payment center.', 'metaBilling'],
    ['Zoma plan has no card', 'No payment method on file.', 'zomaPayment'],
    ['read-only connection', 'This connection is read-only.', 'readOnly'],
    ['Meta token invalid (code 190)', 'Meta error code 190.', 'setup'],
    ['Meta token invalid (code 102)', 'Meta error code 102.', 'setup'],
    ['Meta session expired', 'Error validating access token: Session has expired.', 'setup'],
    ['Meta invalid parameter', '(#100) Invalid parameter', 'metaFix'],
    ['our own Meta pre-validation', 'Meta refused this request: budget is too low.', 'metaFix'],
    ['Meta error with subcode', 'Request failed, subcode 1885183.', 'metaFix'],
    ['Meta error with trace id', 'Something went wrong. fbtrace_id: AbC123', 'metaFix'],
    ['Meta OAuthException that is not about access', 'OAuthException: Unsupported get request.', 'metaFix'],
    ['Meta permission other than ads_management', '(#200) Requires business_management permission', 'metaPermission'],
    ['Meta permission code without the word', 'OAuthException code 294 on this object', 'metaPermission'],
    ['Meta (#10) application permission', '(#10) Application does not have the capability', 'metaPermission'],
    ['Meta ads_management permission', '(#200) Requires ads_management permission', 'setup'],
    ['not connected', 'Meta is not connected.', 'setup'],
    ['asked to reconnect', 'Please reconnect Google.', 'setup'],
    ['token revoked', 'The token was revoked.', 'setup'],
    ['setup unfinished', 'Finish setup first.', 'setup'],
    ['a plain permission message with no Meta error', 'You do not have permission.', 'setup'],
    ['anything else', 'The campaign name is too long.', 'other'],
    ['empty message', '', 'other'],
  ];

  it.each(cases)('%s -> one next step', (_name, message, expected) => {
    const step = zomaErrorNextStep(message);
    expect(classesOf(step)).toEqual([expected]);
    expect(zomaErrorNextStep(message)).toBe(step);
  });

  it('every class above is reachable', () => {
    const reached = new Set(cases.map(([, , c]) => c));
    const viaOptions: ClassName[] = ['databricksRefusal', 'metaFixDatabricks'];
    expect([...reached, ...viaOptions].sort()).toEqual((Object.keys(CLASS) as ClassName[]).sort());
  });
});

describe('ENG-3466 zomaErrorNextStep: which class wins', () => {
  const wins: Array<[string, string, ClassName]> = [
    ['unavailable beats its own word "permission"', CATALOG_UNAVAILABLE, 'unavailable'],
    ['asset access beats "permission" and a Meta code', `(#200) permission error. ${ASSET_ACCESS}`, 'assetAccess'],
    ['catalog reconnect beats "permission"', CATALOG_RECONNECT, 'catalogReconnect'],
    ['LinkedIn account choice beats the generic account choice', 'Multiple LinkedIn Ads accounts and Multiple Meta ad accounts.', 'linkedInWhichAccount'],
    ['account choice beats a stale preview', 'Multiple Meta ad accounts; preview_token ignored.', 'whichAccount'],
    ['LinkedIn reconnect beats generic setup', 'LinkedIn Ads account needs to be reconnected (access token expired).', 'linkedInReconnect'],
    ['plan needed beats payment method', 'This needs an active Zoma plan; no payment method on file.', 'planNeeded'],
    ['stale preview beats a Meta validation error', 'preview_token expired (#100) Invalid parameter', 'freshPreview'],
    ['Meta billing beats the Zoma card', 'No Payment Method. Add a payment method.', 'metaBilling'],
    ['Zoma card beats read-only', 'No payment method on file for this read-only plan.', 'zomaPayment'],
    ['read-only beats a Meta token error', 'This connection is read-only (code 190).', 'readOnly'],
    ['Meta token error beats Meta validation', '(#100) Invalid parameter, code 190', 'setup'],
    ['Meta permission beats Meta fix on the same error', '(#100) Invalid parameter: missing permission', 'metaPermission'],
    ['ads_management inside a Meta error is setup', 'OAuthException: ads_management permission missing', 'setup'],
    ['Meta validation beats generic setup words', '(#100) Invalid parameter: campaign not ready', 'metaFix'],
    ['an expired Meta session inside a validation error is setup', '(#100) Invalid parameter: the session has expired', 'setup'],
    ['plan needed beats a stale preview', 'This needs an active Zoma plan (preview_token kept).', 'planNeeded'],
  ];

  it.each(wins)('%s', (_name, message, expected) => {
    expect(classesOf(zomaErrorNextStep(message))).toEqual([expected]);
  });

  it('an unavailable refusal is matched exactly, not as a substring', () => {
    expect(classesOf(zomaErrorNextStep(`${AD_LIBRARY_UNAVAILABLE} extra`))).not.toContain('unavailable');
    expect(classesOf(zomaErrorNextStep(`prefix ${CATALOG_UNAVAILABLE}`))).not.toContain('unavailable');
  });

  it('a catalog reconnect is matched at the start of the message only', () => {
    expect(classesOf(zomaErrorNextStep(`Error: ${CATALOG_RECONNECT}`))).not.toContain('catalogReconnect');
  });

  it('"No Payment Method" is case sensitive: the lowercase Zoma wording stays with zoma_status', () => {
    expect(classesOf(zomaErrorNextStep('No Payment Method'))).toEqual(['metaBilling']);
    expect(classesOf(zomaErrorNextStep('No Payment Method on file'))).toEqual(['zomaPayment']);
    expect(classesOf(zomaErrorNextStep('no payment method'))).toEqual(['zomaPayment']);
  });

  it('the unavailable and asset-access steps tell the agent not to send the user to reconnect', () => {
    for (const message of [CATALOG_UNAVAILABLE, ASSET_ACCESS]) {
      const step = zomaErrorNextStep(message);
      expect(step).toMatch(/do not call zoma_status/i);
      expect(step).not.toMatch(/^Call zoma_status/);
    }
  });
});

describe('ENG-3466 zomaErrorNextStep: Databricks callers', () => {
  const dbx = { databricks: true };

  it('the Databricks gate refusal gets its own step only for a Databricks caller', () => {
    const message = 'Not available from Databricks: this change can raise spend.';
    expect(classesOf(zomaErrorNextStep(message, dbx))).toEqual(['databricksRefusal']);
    expect(classesOf(zomaErrorNextStep(message))).not.toContain('databricksRefusal');
    expect(classesOf(zomaErrorNextStep(message, { databricks: false }))).not.toContain('databricksRefusal');
  });

  it('a Meta fix is worded as retry for Databricks and as preview-again otherwise', () => {
    expect(classesOf(zomaErrorNextStep('(#100) Invalid parameter', dbx))).toEqual(['metaFixDatabricks']);
    expect(classesOf(zomaErrorNextStep('(#100) Invalid parameter'))).toEqual(['metaFix']);
  });

  it('unavailable, asset access and catalog reconnect still win for a Databricks caller', () => {
    expect(classesOf(zomaErrorNextStep(CATALOG_UNAVAILABLE, dbx))).toEqual(['unavailable']);
    expect(classesOf(zomaErrorNextStep(ASSET_ACCESS, dbx))).toEqual(['assetAccess']);
    expect(classesOf(zomaErrorNextStep(CATALOG_RECONNECT, dbx))).toEqual(['catalogReconnect']);
  });

  it.each([
    ['Meta is not connected.', 'setup'],
    ['(#200) Requires business_management permission', 'metaPermission'],
    ['The campaign name is too long.', 'other'],
    ['This connection is read-only.', 'readOnly'],
  ] as Array<[string, ClassName]>)('%s is the same class with or without Databricks', (message, expected) => {
    expect(classesOf(zomaErrorNextStep(message, dbx))).toEqual([expected]);
    expect(zomaErrorNextStep(message, dbx)).toBe(zomaErrorNextStep(message));
  });
});

describe('ENG-3466 zomaErrorNextStep: account choice and the Google flag', () => {
  it('names customer_id only while Google is on', () => {
    const message = 'Multiple Meta ad accounts are connected.';
    expect(zomaErrorNextStep(message)).not.toMatch(/customer_id/);
    process.env[GOOGLE_FLAG] = 'true';
    expect(zomaErrorNextStep(message)).toMatch(/customer_id \(Google\)/);
    process.env[GOOGLE_FLAG] = 'TRUE';
    expect(zomaErrorNextStep(message)).not.toMatch(/customer_id/);
  });

  it('the LinkedIn account choice never names customer_id', () => {
    process.env[GOOGLE_FLAG] = 'true';
    expect(zomaErrorNextStep('Multiple LinkedIn Ads accounts are connected.')).not.toMatch(/customer_id/);
  });
});

describe('ENG-3466 zomaErrorNextStep: waiting on a browser step', () => {
  const links = [
    'https://www.facebook.com/v21.0/dialog/oauth?client_id=1',
    'https://facebook.com/v19.0/dialog/oauth?client_id=1',
    'https://accounts.google.com/o/oauth2/v2/auth?x=1',
    'https://www.linkedin.com/oauth/v2/authorization?x=1',
    'https://api.x.com/oauth/authorize?x=1',
    'https://twitter.com/oauth/authorize?x=1',
    'https://api.agentweb.example/api/zoma/setup?token=1',
    'https://api.agentweb.example/api/oauth/meta/start',
  ];

  it.each(links)('a message with %s ends with the wait instruction, once', (link) => {
    const step = zomaErrorNextStep(`Please reconnect here: ${link}`);
    expect(step.endsWith(` ${ZOMA_WAIT_AFTER_LINK}`)).toBe(true);
    expect(step.split(ZOMA_WAIT_AFTER_LINK)).toHaveLength(2);
  });

  it.each([
    'https://www.facebook.com/business/help/123',
    'https://business.facebook.com/billing_hub/payment_settings',
    'https://example.com/docs/oauth',
    'http://accounts.google.com/',
  ])('a message with %s gets no wait instruction', (link) => {
    expect(zomaErrorNextStep(`Not connected. See ${link}`)).not.toContain(ZOMA_WAIT_AFTER_LINK);
  });

  it('a step that already says wait=true is not given the wait instruction again', () => {
    const step = zomaErrorNextStep(CATALOG_RECONNECT);
    expect(step).toMatch(/wait=true/);
    expect(step).not.toContain(ZOMA_WAIT_AFTER_LINK);
    const billing = zomaErrorNextStep('No Payment Method. Reconnect at https://www.facebook.com/v21.0/dialog/oauth?x=1');
    expect(classesOf(billing)).toEqual(['metaBilling']);
    expect(billing).not.toContain(ZOMA_WAIT_AFTER_LINK);
  });

  it('the wait instruction itself tells the agent to call zoma_status with wait=true', () => {
    expect(ZOMA_WAIT_AFTER_LINK).toMatch(/zoma_status with wait=true/);
  });
});

describe('ENG-3466 next steps do not leak internals or send users to the Emma app', () => {
  const messages = [
    CATALOG_UNAVAILABLE,
    ASSET_ACCESS,
    CATALOG_RECONNECT,
    'Multiple Meta ad accounts are connected.',
    'This change needs an active Zoma plan.',
    '(#100) Invalid parameter',
    '(#200) Requires business_management permission',
    'Meta is not connected.',
    'Error: ENOENT /srv/app/backend/src/mcp/x.ts:12 at Object.<anonymous> token=EAAB-secret-123 userId=u_42',
    '',
  ];

  it.each(messages)('the step for %p is one line of guidance and repeats none of the message', (message) => {
    for (const options of [{}, { databricks: true }]) {
      const step = zomaErrorNextStep(message, options);
      expect(step.trim()).toBe(step);
      expect(step.length).toBeGreaterThan(20);
      expect(step).not.toMatch(/\n/);
      expect(step).not.toMatch(/undefined|null|\[object|EAAB|u_42|\/srv\/|\.ts\b|stack/);
      expect(step).not.toMatch(/Settings ->|Connected accounts|agentweb\.pro|\bEmma\b/);
    }
  });

  it('toZomaVoice replaces every mention of the Emma settings screen, with or without the space', () => {
    const text = 'Reconnect under Settings -> Connected accounts. Or under Settings ->Connected accounts.';
    const out = toZomaVoice(text);
    expect(out).not.toMatch(/Settings/);
    expect(out.match(/with a fresh Zoma connect link \(call zoma_status\)/g)).toHaveLength(2);
    expect(toZomaVoice('')).toBe('');
    expect(toZomaVoice('Open Settings to change your name.')).toBe('Open Settings to change your name.');
  });
});

describe('ENG-3466 zomaNextStep: when nothing is appended', () => {
  it.each([
    ['the friend path by flag', 'meta_ads_read', { ads_experience: 'not_interested', preview_token: 't' }],
    ['the friend path by summary', 'meta_ads_write', { summary: ZOMA_NOT_INTERESTED_MESSAGE, success: false }],
    ['zoma_status, even on failure', 'zoma_status', { success: false, message: 'Meta is not connected.' }],
    ['a result with its own next_step', 'meta_ads_write', { next_step: 'do this', success: false, preview_token: 't' }],
  ] as Array<[string, string, Record<string, unknown>]>)('%s -> null', (_name, tool, result) => {
    expect(zomaNextStep(tool, { confirm: true }, result)).toBeNull();
    expect(zomaNextStep(tool, { confirm: true }, result, { databricks: true })).toBeNull();
  });

  it.each([[''], [5], [null], [{}]])('a next_step of %p does not count as carrying one', (nextStep) => {
    expect(typeof zomaNextStep('meta_ads_read', {}, { next_step: nextStep })).toBe('string');
  });

  it('zoma_status with a non-object result still gets a step (only an object result is passed through)', () => {
    expect(typeof zomaNextStep('zoma_status', {}, 'text')).toBe('string');
    expect(typeof zomaNextStep('zoma_status', {}, [{ next_step: 'x' }])).toBe('string');
  });
});

describe('ENG-3466 zomaNextStep: result states, in order', () => {
  it('Custom Audience terms: needs both the status and a terms_url, and wins over a failure', () => {
    const terms = { status: 'TERMS_NOT_ACCEPTED', terms_url: 'https://business.facebook.com/ads/manage/customaudiences/tos', success: false };
    expect(zomaNextStep('zoma_audiences_write', {}, terms)).toMatch(/waiting_for=meta_custom_audience_terms/);
    expect(zomaNextStep('zoma_audiences_write', {}, { status: 'TERMS_NOT_ACCEPTED', success: false, message: 'x' })).toMatch(CLASS.other);
    expect(zomaNextStep('zoma_audiences_write', {}, { terms_url: 'https://x', success: false, message: 'x' })).toMatch(CLASS.other);
  });

  it('a failure is routed by its message, then its error, through the same classes', () => {
    expect(classesOf(zomaNextStep('meta_ads_write', {}, { success: false, message: 'Meta is not connected.' }) as string)).toEqual(['setup']);
    expect(classesOf(zomaNextStep('meta_ads_write', {}, { success: false, error: '(#100) Invalid parameter' }) as string)).toEqual(['metaFix']);
    expect(classesOf(zomaNextStep('meta_ads_write', {}, { success: false, message: 'too long', error: 'Meta is not connected.' }) as string)).toEqual(['other']);
    expect(classesOf(zomaNextStep('meta_ads_write', {}, { success: false }) as string)).toEqual(['other']);
    expect(classesOf(zomaNextStep('meta_ads_write', {}, { success: false, message: 12345 }) as string)).toEqual(['other']);
  });

  it('a failure passes the Databricks option through', () => {
    const result = { success: false, message: 'Not available from Databricks: can raise spend.' };
    expect(classesOf(zomaNextStep('meta_ads_write', {}, result, { databricks: true }) as string)).toEqual(['databricksRefusal']);
    expect(classesOf(zomaNextStep('meta_ads_write', {}, result) as string)).not.toContain('databricksRefusal');
  });

  it('a failure wins over a preview token and a verification on the same result', () => {
    const step = zomaNextStep('meta_ads_write', { confirm: true }, { success: false, message: 'too long', preview_token: 't', verification: 'CONFIRMED' });
    expect(step).toMatch(CLASS.other);
  });

  it('only success === false is a failure', () => {
    for (const success of [0, null, 'false', undefined]) {
      expect(zomaNextStep('meta_ads_write', {}, { success, preview_token: 't' })).toMatch(/confirm=true and this preview_token/);
    }
  });

  it('a preview wins over a verification, and needs a string token', () => {
    expect(zomaNextStep('meta_ads_write', {}, { preview_token: 't', verification: 'CONFIRMED' })).toMatch(/^Show this preview to the user/);
    expect(zomaNextStep('meta_ads_write', {}, { preview_token: 7, verification: 'CONFIRMED' })).toMatch(/^Done and verified/);
  });

  it('a confirmed Meta write says new objects stay PAUSED', () => {
    expect(zomaNextStep('meta_ads_write', {}, { verification: 'CONFIRMED' })).toMatch(/stay PAUSED until they approve activation/);
  });

  it('a confirmed YouTube write warns against calling the campaign live', () => {
    const step = zomaNextStep('youtube_ads_write', {}, { verification: 'CONFIRMED' }) as string;
    expect(step).toMatch(/Do not say a YouTube campaign is live/);
    expect(step).not.toMatch(/ad sets/);
  });

  it('a confirmed LinkedIn write says what was created is DRAFT', () => {
    const step = zomaNextStep('linkedin_ads_write', {}, { verification: 'CONFIRMED' }) as string;
    expect(step).toMatch(/DRAFT/);
    expect(step).not.toMatch(/stay PAUSED/);
  });

  it.each([['youtube_ads_write'], ['linkedin_ads_write'], ['meta_ads_write'], ['x_ads_write']])(
    'an unconfirmed %s write says to read the object back before retrying',
    (tool) => {
      const step = zomaNextStep(tool, { confirm: true }, { verification: 'UNVERIFIED' }) as string;
      expect(step).toMatch(/not confirmed \(UNVERIFIED\)/);
      expect(step).toMatch(/Re-read the object \(GET\) before retrying/);
    },
  );

  it('a non-string verification is not treated as a verdict', () => {
    expect(zomaNextStep('meta_ads_write', { confirm: true }, { verification: true })).toMatch(/^Read the object back/);
  });

  it('a confirmed launch with a report schedule tells the user about it; an unconfirmed one does not', () => {
    const report_schedule = { enrollment: 'created', status: 'active', cadence: 'weekly', next_report_at: '2026-12-25T09:00:00Z' };
    const confirmed = zomaNextStep('meta_ads_write', {}, { verification: 'CONFIRMED', report_schedule }) as string;
    expect(confirmed).toMatch(/^Done and verified/);
    expect(confirmed).toMatch(/2026-12-25/);
    expect(confirmed).toMatch(/Tell the user\.$/);
    const unconfirmed = zomaNextStep('meta_ads_write', {}, { verification: 'PENDING', report_schedule }) as string;
    expect(unconfirmed).not.toMatch(/2026-12-25/);
    const noSchedule = zomaNextStep('meta_ads_write', {}, { verification: 'CONFIRMED', report_schedule: 'weekly' }) as string;
    expect(noSchedule).toMatch(/\(its own preview\)\.$/);
  });
});

describe('ENG-3466 zomaNextStep: follow-up by tool', () => {
  const EVERY_CHANGE = /Changes are available too; every change is previewed before it runs\.$/;
  const DATABRICKS_CHANGES = /Changes that cannot raise spend are available too/;

  const withChanges: Array<[string, RegExp]> = [
    ['zoma_ads_report', /^zoma_ads_report can be rerun/],
    ['call_google_ads_api', /call_google_ads_reporting_api mode=dashboard/],
    ['call_google_ads_reporting_api', /call_google_ads_reporting_api mode=dashboard/],
    ['google_ads_read', /call_google_ads_reporting_api mode=dashboard/],
    ['google_ads_write', /call_google_ads_reporting_api mode=dashboard/],
    ['google_ads_remove', /call_google_ads_reporting_api mode=dashboard/],
    ['linkedin_ads_read', /^More LinkedIn data/],
    ['linkedin_ads_write', /^More LinkedIn data/],
    ['x_ads_read', /^More X Ads data can be read with x_ads_read/],
    ['x_ads_write', /^More X Ads data can be read with x_ads_read/],
    ['meta_ads_read', /answered by zoma_ads_report/],
    ['list_meta_ads_campaigns', /answered by zoma_ads_report/],
    ['some_tool_that_does_not_exist', /answered by zoma_ads_report/],
    ['', /answered by zoma_ads_report/],
  ];

  it.each(withChanges)('%p: its own follow-up, plus what can be changed', (tool, lead) => {
    const step = zomaNextStep(tool, {}, {}) as string;
    expect(step).toMatch(lead);
    expect(step).toMatch(EVERY_CHANGE);
    const dbx = zomaNextStep(tool, {}, {}, { databricks: true }) as string;
    expect(dbx).toMatch(lead);
    expect(dbx).toMatch(DATABRICKS_CHANGES);
    expect(dbx).not.toMatch(/every change is previewed/);
    expect(dbx).toMatch(/turning ads on, budget, bid or schedule changes and deletes are not available/);
  });

  const fixed: Array<[string, RegExp]> = [
    ['zoma_measurement_report', /^Share report_url with the user/],
    ['zoma_report_schedule', /^Tell the user the schedule now in effect/],
    ['zoma_report_schedule_write', /^Tell the user the schedule now in effect/],
    ['zoma_report_schedule_read', /^Tell the user the schedule now in effect/],
    ['zoma_usage', /^zoma_ads_report shows results/],
    ['zoma_prepare_upload', /^Run the upload_command/],
    ['youtube_ads_read', /only if youtube_ads_write is among your tools/],
  ];

  it.each(fixed)('%s: a fixed follow-up with no change note, the same on Databricks', (tool, lead) => {
    const step = zomaNextStep(tool, {}, {}) as string;
    expect(step).toMatch(lead);
    expect(step).not.toMatch(/Changes (are|that)/);
    expect(zomaNextStep(tool, {}, {}, { databricks: true })).toBe(step);
  });

  it('only a Google tool gets the Google follow-up: a name that merely contains google_ads_ does not', () => {
    expect(zomaNextStep('my_google_ads_tool', {}, {})).toMatch(/answered by zoma_ads_report/);
  });

  it('the Meta report is never offered as the follow-up after a Google, LinkedIn or X call', () => {
    for (const tool of ['google_ads_read', 'call_google_ads_reporting_api', 'linkedin_ads_read', 'x_ads_read']) {
      expect(zomaNextStep(tool, {}, {})).not.toMatch(/zoma_ads_report/);
    }
  });

  it('confirm=true asks for a read-back, but the report and upload tools keep their own step', () => {
    expect(zomaNextStep('meta_ads_write', { confirm: true }, {})).toMatch(/^Read the object back \(GET\)/);
    expect(zomaNextStep('google_ads_write', { confirm: true }, {})).toMatch(/^Read the object back \(GET\)/);
    expect(zomaNextStep('youtube_ads_read', { confirm: true }, {})).toMatch(/^Read the object back \(GET\)/);
    expect(zomaNextStep('zoma_ads_report', { confirm: true }, {})).toMatch(/^zoma_ads_report can be rerun/);
    expect(zomaNextStep('zoma_prepare_upload', { confirm: true }, {})).toMatch(/^Run the upload_command/);
  });

  it.each([['true'], [1], [{}], [undefined]])('confirm=%p is not a confirmation', (confirm) => {
    expect(zomaNextStep('meta_ads_write', { confirm }, {})).toMatch(/answered by zoma_ads_report/);
  });

  it.each([[undefined], [null], ['text'], [0], [[]], [[{ success: false }]]])(
    'a result of %p is treated as a plain success for every tool family',
    (result) => {
      for (const [tool, lead] of [...withChanges, ...fixed]) {
        expect(zomaNextStep(tool, undefined, result)).toMatch(lead);
        expect(zomaNextStep(tool, null, result)).toMatch(lead);
      }
    },
  );

  it('gives the same answer for the same input', () => {
    for (const [tool] of [...withChanges, ...fixed]) {
      expect(zomaNextStep(tool, {}, { a: 1 })).toBe(zomaNextStep(tool, {}, { a: 1 }));
    }
  });
});

describe('ENG-3466 zomaUseWhen', () => {
  const names = Object.keys(ZOMA_USE_WHEN);

  it('has a lead-in for every key, and each reads on from "Use when the user"', () => {
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) {
      const lead = zomaUseWhen(name, {}, false) as string;
      expect(lead).toBe(ZOMA_USE_WHEN[name]);
      expect(lead).toMatch(/^(asks|wants|is|encounters) /);
      expect(lead.trim()).toBe(lead);
      expect(lead).not.toMatch(/\n|\.$/);
      expect(lead.length).toBeGreaterThan(20);
      expect(lead.length).toBeLessThan(260);
    }
  });

  it('keys are tool names: lower snake case, no duplicates after trimming or lowercasing', () => {
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(new Set(names.map((n) => n.trim().toLowerCase())).size).toBe(names.length);
  });

  it('no two tools share a lead-in', () => {
    const leads = names.map((n) => ZOMA_USE_WHEN[n]);
    expect(new Set(leads).size).toBe(leads.length);
  });

  it('no lead-in names an internal system or the Emma app', () => {
    for (const name of names) {
      expect(ZOMA_USE_WHEN[name]).not.toMatch(/\bEmma\b|AgentWeb|DynamoDB|Marketing API|Graph API|aw_/);
    }
  });

  it.each([['not_a_tool'], [''], ['META_ADS_READ'], [' meta_ads_read'], ['meta_ads_read ']])(
    'an unknown name %p gives undefined',
    (name) => {
      expect(zomaUseWhen(name, {}, false)).toBeUndefined();
      expect(zomaUseWhen(name, {}, true)).toBeUndefined();
    },
  );

  // Names that exist on Object.prototype are not tools. Before ENG-3466 'constructor' returned a function
  // and withUseWhen wrote "Use when the user function Object() { [native code] }." into the description.
  it.each([['constructor'], ['toString'], ['hasOwnProperty'], ['valueOf'], ['__proto__']])(
    'the inherited name %p gives undefined, and withUseWhen passes such a tool through unchanged',
    (name) => {
      expect(zomaUseWhen(name, {}, false)).toBeUndefined();
      expect(zomaUseWhen(name, {}, true)).toBeUndefined();
      const tool = { name, description: 'Original.' };
      expect(withUseWhen([tool], { xMedia: false })[0]).toBe(tool);
    },
  );

  describe('x_ads_write and the media flag', () => {
    it('mentions uploading media only when media is on', () => {
      const off = zomaUseWhen('x_ads_write', {}, false) as string;
      const on = zomaUseWhen('x_ads_write', {}, true) as string;
      expect(off).toBe(ZOMA_USE_WHEN.x_ads_write);
      expect(off).not.toMatch(/upload/);
      expect(on).toMatch(/upload an image or video/);
      expect(on.startsWith('wants to create, pause or turn on X (Twitter) ad campaigns')).toBe(true);
    });

    it('reads the flag from the env it is given when no explicit value is passed', () => {
      expect(zomaUseWhen('x_ads_write', { [X_MEDIA_FLAG]: 'true' })).toMatch(/upload an image or video/);
      expect(zomaUseWhen('x_ads_write', { [X_MEDIA_FLAG]: 'false' })).toBe(ZOMA_USE_WHEN.x_ads_write);
      expect(zomaUseWhen('x_ads_write', { [X_MEDIA_FLAG]: '1' })).toBe(ZOMA_USE_WHEN.x_ads_write);
      expect(zomaUseWhen('x_ads_write', {})).toBe(ZOMA_USE_WHEN.x_ads_write);
    });

    it('an explicit value wins over the env', () => {
      expect(zomaUseWhen('x_ads_write', { [X_MEDIA_FLAG]: 'true' }, false)).toBe(ZOMA_USE_WHEN.x_ads_write);
      expect(zomaUseWhen('x_ads_write', {}, true)).toMatch(/upload an image or video/);
    });

    it('the flag changes no other tool', () => {
      for (const name of names.filter((n) => n !== 'x_ads_write')) {
        expect(zomaUseWhen(name, {}, true)).toBe(ZOMA_USE_WHEN[name]);
      }
    });
  });

  describe('withUseWhen', () => {
    it('puts the lead-in in front and keeps the original description word for word', () => {
      const original = 'Reads things. PREVIEW first; confirm=true with the preview_token.';
      const [out] = withUseWhen([{ name: 'meta_ads_write', description: original, inputSchema: { type: 'object' } }], { xMedia: false });
      expect(out.description).toBe(`Use when the user ${ZOMA_USE_WHEN.meta_ads_write}. ${original}`);
      expect(out.inputSchema).toEqual({ type: 'object' });
    });

    it('does not change the tools it is given, and returns new objects only for changed tools', () => {
      const known = { name: 'zoma_usage', description: 'Usage.' };
      const unknown = { name: 'not_a_tool', description: 'Other.' };
      const input = [known, unknown];
      const out = withUseWhen(input, { xMedia: false });
      expect(known.description).toBe('Usage.');
      expect(out).not.toBe(input);
      expect(out[0]).not.toBe(known);
      expect(out[1]).toBe(unknown);
      expect(out).toHaveLength(2);
    });

    it('keeps order and length', () => {
      const input = names.map((name) => ({ name, description: `d-${name}` }));
      const out = withUseWhen(input, { xMedia: false });
      expect(out.map((t) => t.name)).toEqual(names);
      for (const t of out) expect(t.description).toBe(`Use when the user ${ZOMA_USE_WHEN[t.name]}. d-${t.name}`);
    });

    it.each([
      ['no name', { description: 'x' }],
      ['an empty name', { name: '', description: 'x' }],
      ['no description', { name: 'zoma_usage' }],
      ['a description that is not a string', { name: 'zoma_usage', description: 5 as unknown as string }],
    ])('a tool with %s is passed through as the same object', (_name, tool) => {
      const [out] = withUseWhen([tool as { name?: string; description?: string }], { xMedia: false });
      expect(out).toBe(tool);
    });

    it('an empty description still gets the lead-in', () => {
      const [out] = withUseWhen([{ name: 'zoma_usage', description: '' }], { xMedia: false });
      expect(out.description).toBe(`Use when the user ${ZOMA_USE_WHEN.zoma_usage}. `);
    });

    it('an empty list gives an empty list', () => {
      expect(withUseWhen([])).toEqual([]);
    });

    it('uses the explicit media option, and the process flag when none is given', () => {
      const tool = [{ name: 'x_ads_write', description: 'X.' }];
      expect(withUseWhen(tool, { xMedia: true })[0].description).toMatch(/upload an image or video/);
      expect(withUseWhen(tool, { xMedia: false })[0].description).not.toMatch(/upload/);
      expect(withUseWhen(tool)[0].description).not.toMatch(/upload/);
      process.env[X_MEDIA_FLAG] = 'true';
      expect(withUseWhen(tool)[0].description).toMatch(/upload an image or video/);
      expect(withUseWhen(tool, { xMedia: false })[0].description).not.toMatch(/upload/);
    });
  });
});
