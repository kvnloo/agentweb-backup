/**
 * ENG-3309 (child of ENG-2879): fresh-account first-ad step coverage.
 * Maps every Zoma MCP tool on the first-ad journey and checks, mock-only:
 *  1. each step's tool is advertised in the Zoma manifest with an input schema;
 *  2. write steps require entity_type/action and gate on preview -> confirm (preview_token);
 *  3. each write's result carries the id the next step needs (campaign -> ad set -> ad).
 * No live ad accounts, no spend, no persistence.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import '../emma/tools';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

/** The fresh-account first-ad journey, in order. */
const JOURNEY = [
  { step: 'status/onboarding', tool: 'zoma_status' },
  { step: 'account discovery', tool: 'list_meta_ads_campaigns' },
  { step: 'page discovery', tool: 'ads_get_ad_account_pages' },
  { step: 'local file upload', tool: 'zoma_prepare_upload' },
  { step: 'id reads', tool: 'meta_ads_read' },
  { step: 'creative + campaign/ad set/ad writes', tool: 'meta_ads_write' },
] as const;

describe('ENG-3309 first-ad journey tools are registered', () => {
  const manifest = getMetaToolkitManifest(undefined, { measurementReports: false });
  const byName = new Map(manifest.map((d: any) => [d.name, d]));

  it.each(JOURNEY.map((j) => [j.step, j.tool]))('%s -> %s is advertised with an object input schema', (_s, tool) => {
    const def: any = byName.get(tool);
    expect(def).toBeDefined();
    const schema = def.inputSchema ?? def.input_schema ?? def.parameters;
    expect(schema?.type).toBe('object');
    expect(typeof def.description).toBe('string');
  });

  it('meta_ads_write requires entity_type + action and exposes the creative and guarded entities', () => {
    const def: any = byName.get('meta_ads_write');
    const schema = def.inputSchema ?? def.input_schema ?? def.parameters;
    expect(schema.required).toEqual(expect.arrayContaining(['entity_type', 'action']));
    expect(schema.properties.entity_type.enum).toEqual(expect.arrayContaining(['CAMPAIGN', 'AD_SET', 'AD', 'AD_CREATIVE']));
    expect(schema.properties).toHaveProperty('confirm');
    expect(schema.properties).toHaveProperty('preview_token');
  });
});

function deps(): MetaToolkitWriteDeps & { ids: string[] } {
  const ids = ['1001', '2002', '3003'];
  let n = 0;
  let last = '';
  const d: any = {
    ids,
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_management'], page_id: 'p1', pages: [{ id: 'p1', access_token: 'pt' }] } },
    ]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params: { ...params }, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, cid?: string, as?: string, ad?: string, params?: any) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: cid, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn(async () => {
      last = ids[n++];
      return { result: { success: true, message: 'ok' }, createdId: last };
    }),
    readBack: jest.fn(async (..._a: any[]) => (last ? { id: last, status: 'PAUSED', effective_status: 'PAUSED' } : null)),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    assertPageAccess: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  };
  return d;
}

async function previewThenConfirm(d: MetaToolkitWriteDeps, args: any) {
  const p: any = await executeMetaToolkitWrite('u1', args, d);
  expect(p.status).toBe('PREVIEW');
  expect(typeof p.preview_token).toBe('string');
  return executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, d) as Promise<any>;
}

const idOf = (r: any) => String(r.id ?? r.created_id ?? r.createdId ?? r.entity_id ?? '');

describe('ENG-3309 preview -> confirm gating on journey writes', () => {
  const campaign = { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS' } };

  it('preview dispatches nothing', async () => {
    const d = deps();
    await executeMetaToolkitWrite('u1', campaign, d);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('confirm without a preview_token is refused, nothing sent', async () => {
    const d = deps();
    await expect(executeMetaToolkitWrite('u1', { ...campaign, confirm: true }, d)).resolves.toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('a token for different arguments is refused, nothing sent', async () => {
    const d = deps();
    const p: any = await executeMetaToolkitWrite('u1', campaign, d);
    const tampered = { ...campaign, params: { ...campaign.params, name: 'Other' } };
    await expect(executeMetaToolkitWrite('u1', { ...tampered, confirm: true, preview_token: p.preview_token }, d)).resolves.toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
    expect(d.dispatch).not.toHaveBeenCalled();
  });
});

describe('ENG-3309 each write returns the id the next step needs', () => {
  it('campaign id -> ad set CREATE -> ad set id -> ad CREATE', async () => {
    const d = deps();
    const c = await previewThenConfirm(d, { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS' } });
    expect(c).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(idOf(c)).toBe('1001');

    const s = await previewThenConfirm(d, { entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: idOf(c), params: { name: 'S' } });
    expect(s).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(idOf(s)).toBe('2002');
    expect((d.dispatch as jest.Mock).mock.calls[1][1].campaign_id).toBe('1001');

    const a = await previewThenConfirm(d, { entity_type: 'AD', action: 'CREATE', account_id: '111', ad_set_id: idOf(s), params: { name: 'A', creative_id: '555' } });
    expect(a).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(idOf(a)).toBe('3003');
    expect((d.dispatch as jest.Mock).mock.calls[2][1].ad_set_id).toBe('2002');
  });
});
