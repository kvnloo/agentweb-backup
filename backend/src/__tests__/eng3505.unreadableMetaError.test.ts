/**
 * ENG-3505: Meta may apply a write and then answer with a body that is not JSON. That outcome is
 * unknown, so the toolkit must say UNCONFIRMED; FAILED invites a retry and a duplicate campaign.
 * Real toolkit executor, metaService and Meta SDK; only the HTTP call is faked.
 */
const mockHttp = jest.fn();
jest.mock('axios', () => Object.assign((...a: unknown[]) => mockHttp(...a), jest.requireActual('axios')));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { metaService } from '../services/metaService';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { isOutcomeUnknownFailure } from '../mcp/zomaWriteGuard';

const ARGS = { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS' } };

function deps(): MetaToolkitWriteDeps {
  return {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_management'] } }]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, _c?: string, _s?: string, _a?: string, params?: any) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, params },
    })),
    // The same shape AgentModeService.createMetaAdsCampaign returns when the SDK throws.
    dispatch: jest.fn(async (_u: string, d: any) => {
      try {
        const campaign: any = await metaService.createCampaign('111', 't', d.params);
        return { result: { success: true }, createdId: campaign.id };
      } catch (error: any) {
        return { result: { success: false, message: error.message, error: error.message, code: error?.status ?? error?.response?.status } };
      }
    }) as any,
    readBack: jest.fn(),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps;
}

async function confirmTwice(status: number, data: unknown) {
  mockHttp.mockRejectedValue({ response: { status, data, headers: {} }, request: {} });
  const d = deps();
  const preview: any = await executeMetaToolkitWrite('u1', ARGS, d);
  expect(preview.status).toBe('PREVIEW');
  const confirm = () => executeMetaToolkitWrite('u1', { ...ARGS, confirm: true, preview_token: preview.preview_token }, d) as Promise<any>;
  return { first: await confirm(), again: await confirm() };
}

beforeEach(() => {
  mockHttp.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ENG-3505 a Meta answer that cannot be read', () => {
  it.each([
    ['an HTML 500', 500, '<!DOCTYPE html><html><body>Sorry, something went wrong.</body></html>'],
    ['a plain-text 503', 503, 'worker unavailable'],
    ['a 502 that starts with a number', 502, '502 Bad Gateway'],
    ['an empty 504', 504, ''],
    ['a cut-off JSON 500', 500, '{"error":{"message":"An unk'],
    ['a braces-only 500', 500, '{upstream error}'],
    ['an answer that was cut off (ENG-3658)', 200, undefined],
  ])('%s is UNCONFIRMED, and repeating the confirm sends nothing', async (_n, status, body) => {
    const { first, again } = await confirmTwice(status, body);
    expect(first).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: null });
    expect(first.status).not.toBe('FAILED');
    expect(first.message).toMatch(/may or may not have been applied.*do not retry blindly/i);
    expect(again).toMatchObject({ verification: 'UNCONFIRMED', replayed: true });
    expect(mockHttp).toHaveBeenCalledTimes(1);
  });

  it('a 500 with a normal Meta error body is still UNCONFIRMED', async () => {
    const { first } = await confirmTwice(500, { error: { message: 'An unknown error occurred', code: 1 } });
    expect(first.verification).toBe('UNCONFIRMED');
  });

  it('a clear refusal from Meta is still FAILED, even when its text mentions JSON', async () => {
    const { first } = await confirmTwice(400, { error: { message: '(#100) targeting is not valid JSON', code: 100 } });
    expect(first).toMatchObject({ status: 'FAILED', success: false });
    expect(first.verification).toBeUndefined();
  });

  it('a failure with no status and no unreadable answer stays definite', () => {
    expect(isOutcomeUnknownFailure({ success: false, error: 'Campaign CREATE requires "name".' })).toBe(false);
  });
});
