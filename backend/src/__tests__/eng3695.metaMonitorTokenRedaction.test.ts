/**
 * ENG-3695: when Meta refuses a monitoring call and repeats the access token in its message, the token is not in the
 * backend log, the alert email or the launch answer. The rest of Meta's message stays.
 */
import { format } from 'util';

const mockListAds = jest.fn();
const mockResolvePixel = jest.fn();
const mockSendEmail = jest.fn();
jest.mock('../services/metaService', () => ({
  metaService: { listPixels: jest.fn().mockResolvedValue({ pixels: [] }), listAdsForUtmAudit: (...a: any[]) => mockListAds(...a), resolveMetaPixelWithDefault: (...a: any[]) => mockResolvePixel(...a) },
  MetaService: {},
}));
jest.mock('../services/chatbotService', () => ({ chatbotDb: { recordMetaMeasurementCheck: jest.fn() } }));
jest.mock('../services/metaAttributionCoverage', () => ({ computeClickIdCoverageForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/settingsService', () => ({ settingsService: { setSettingIfAbsent: jest.fn().mockResolvedValue(true), getJsonArraySetting: async (_k: string, fallback: string[]) => fallback } }));
jest.mock('../services/emailService', () => ({ emailService: { sendEmail: (...a: any[]) => mockSendEmail(...a), escapeHtml: (s: string) => s } }));

import { buildAlertContextForAccount } from '../services/metaAlertContext';
import { sendMetaConnectionExpiredAlert } from '../services/metaConnectionExpiredAlert';
import { countPixelRelayEvents } from '../services/metaConversionDivergence';
import { relayLeadStatusEvent } from '../services/metaConversionRelay';
import { fetchDestinationInputs } from '../services/metaDestinationCoverage';
import { runMetaTrackingGate } from '../services/metaLaunchGate';
import { fetchOptimisationInputs } from '../services/metaOptimisationCoverage';
import { fetchDailyAdAccountActivity } from '../services/metaTrackingMonitor';

const TOKEN = `EAA${'b'.repeat(40)}`;
const SAID = 'Error validating access token: Malformed access token';
const refusal = { message: `${SAID} ${TOKEN}`, type: 'OAuthException', code: 190 };
const refused: any = async () => ({ ok: false, status: 400, json: async () => ({ error: refusal }) });
const thrown = () => new Error(refusal.message);
const creds = { accountId: '5', accessToken: TOKEN } as any;

let logged: string[] = [];
const realFetch = global.fetch;
const realEnv = process.env.NODE_ENV;
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation((...args) => { logged.push(format(...args)); });
  mockSendEmail.mockReset().mockResolvedValue('sent');
  mockResolvePixel.mockResolvedValue(undefined);
  mockListAds.mockResolvedValue({ items: [], truncated: false, pagesFetched: 1 });
});
afterEach(() => { global.fetch = realFetch; process.env.NODE_ENV = realEnv; jest.restoreAllMocks(); });

const expectRedacted = (text: string) => {
  expect(text).toContain(`${SAID} [redacted]`);
  expect(text).not.toContain(TOKEN);
};

it.each([
  ['the pixel stats', () => countPixelRelayEvents('5', TOKEN, ['Lead'], { sinceMs: 1, untilMs: 2 }, { fetchImpl: refused })],
  ['the alert context', () => { global.fetch = refused; return buildAlertContextForAccount({}, '5', TOKEN, []); }],
] as [string, () => Promise<unknown>][])('a refusal of %s is logged without the token', async (_what, run) => {
  await run();
  expectRedacted(logged.join('\n'));
});

it.each([
  ['daily activity', fetchDailyAdAccountActivity as any, 7],
  ['ad set goals', fetchOptimisationInputs as any, undefined],
  ['destinations', fetchDestinationInputs as any, undefined],
])('the error the monitor prints for refused %s holds no token, also when the request itself throws', async (_what, read, days) => {
  for (const fetchImpl of [refused, async () => { throw thrown(); }]) {
    const result = await (days ? read('5', TOKEN, days, { fetchImpl }) : read('5', TOKEN, { fetchImpl }));
    expectRedacted(String(result.error));
  }
});

it('a dead token is still reported as one', async () => {
  expect((await fetchDailyAdAccountActivity('5', TOKEN, 7, { fetchImpl: refused })).status).toBe('token_error');
});

it("the 'connection expired' email has Meta's message without the token", async () => {
  process.env.NODE_ENV = 'production';
  expect(await sendMetaConnectionExpiredAlert({ accountId: '5', error: refusal.message })).toBe(true);
  const [, , text, html] = mockSendEmail.mock.calls[0];
  expectRedacted(text);
  expectRedacted(html);
});

it('a conversion relay that throws logs and returns no token', async () => {
  const deps: any = { shouldAttemptSend: () => true, isAccountPaused: () => false, getUserById: jest.fn().mockRejectedValue(thrown()) };
  const lead = { leadId: 'l1', listId: 'li1', email: 'buyer@verify.opslane.com', status: 'won' };
  const result: any = await relayLeadStatusEvent({ listId: 'li1', userId: 'u1', lead, conversionKind: 'won' } as any, deps);
  expect(result.failed).toBe(true);
  expectRedacted(result.error);
  expectRedacted(logged.join('\n'));
});

it.each([
  ["Meta's message", { ...refusal }],
  ["Meta's text for people", { ...refusal, error_user_msg: refusal.message }],
])('a launch blocked by an unreadable creative shows and logs %s without the token', async (_what, error) => {
  const resolveCreativeDestinations = jest.fn().mockRejectedValue(Object.assign(new Error('Request failed'), { response: { status: 400, data: { error } } }));
  const out = await runMetaTrackingGate(creds, '9', 'AD_CREATE', false, undefined, { resolveCreativeDestinations }, undefined, [], ['7']);
  expect(out.proceed).toBe(false);
  expectRedacted(out.blockResult.error);
  expectRedacted(logged.join('\n'));
});

it('a launch blocked because its ads can\'t be read shows no token', async () => {
  mockListAds.mockRejectedValue(thrown());
  const out = await runMetaTrackingGate(creds, '9', 'CAMPAIGN_UPDATE', false);
  expect(out.proceed).toBe(false);
  expectRedacted(out.blockResult.error);
});
