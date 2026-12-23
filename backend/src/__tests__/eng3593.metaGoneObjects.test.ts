/**
 * ENG-3593: Meta still returns deleted and archived campaigns, ad sets and ads when they are read by id, but refuses to
 * change them (an archived one can only be renamed or deleted). meta_ads_write must say so before anyone approves a preview.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

function run(entity: string, params: Record<string, unknown>, current: Record<string, unknown> | null, gateRefusal?: string) {
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 't', granted_scopes: ['ads_management'] } }],
    previewMoney: async (_u: string, _a: string, p: any) => ({ params: p, currency: 'USD', confirmation: '' }),
    preview: jest.fn(async (_u: string, entity_type: string, action: string) => (gateRefusal ? { success: false, error: gateRefusal } : { success: true, awaitingUserConfirmation: true, summary: 's', metaWriteDispatch: { entity_type, action, params } })),
    dispatch: jest.fn(),
    readBack: async () => current,
    assertCreativeOwned: async () => undefined,
    spendCeilingPolicy: () => null,
    secret: () => 's',
    now: () => Date.parse('2026-12-23T15:00:00Z'),
    consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps & { preview: jest.Mock; dispatch: jest.Mock };
  const idField = entity === 'CAMPAIGN' ? 'campaign_id' : entity === 'AD_SET' ? 'ad_set_id' : 'ad_id';
  return { deps, result: executeMetaToolkitWrite('u1', { entity_type: entity, action: 'UPDATE', account_id: '111', [idField]: '5', params }, deps) };
}

const CHANGES: Array<[string, Record<string, unknown>]> = [
  ['CAMPAIGN', { status: 'ACTIVE' }],
  ['CAMPAIGN', { status: 'PAUSED' }],
  ['CAMPAIGN', { daily_budget: 50 }],
  ['AD_SET', { status: 'ACTIVE' }],
  ['AD_SET', { targeting: { geo_locations: { countries: ['US'] } } }],
  ['AD', { status: 'ACTIVE' }],
  ['AD', { creative_id: '200' }],
  ['AD', { name: 'New', status: 'PAUSED' }],
];

const DELETED = 'is deleted and cannot be changed. Nothing was sent to Meta.';
const ARCHIVED = 'is archived. Meta only allows renaming or deleting it. Nothing was sent to Meta.';

describe('ENG-3593 meta_ads_write UPDATE and objects that are gone in Meta', () => {
  it.each(CHANGES.flatMap(([entity, params]) => [[entity, params, 'DELETED', DELETED], [entity, params, 'ARCHIVED', ARCHIVED]] as const))(
    '%s %j on a %s one is refused before a preview', async (entity, params, status, message) => {
      const { deps, result } = run(entity, params, { id: '5', name: 'Spring sale', status });
      await expect(result).rejects.toThrow(`${entity} "Spring sale" (5) ${message}`);
      expect(deps.preview).not.toHaveBeenCalled();
      expect(deps.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(['CAMPAIGN', 'AD_SET', 'AD'])('a rename on its own still previews for an archived %s, but not for a deleted one', async (entity) => {
    await expect(run(entity, { name: 'New' }, { id: '5', name: 'Old', status: 'ARCHIVED' }).result).resolves.toMatchObject({ status: 'PREVIEW' });
    await expect(run(entity, { name: 'New' }, { id: '5', status: 'DELETED' }).result).rejects.toThrow(`${entity} 5 ${DELETED}`);
  });

  it.each([
    ...CHANGES.map(([entity, params]) => [entity, params, 'PAUSED'] as const),
    ...CHANGES.filter(([, params]) => params.status !== 'ACTIVE').map(([entity, params]) => [entity, params, 'unreadable'] as const),
  ])('%s %j still previews when the current one is %s', async (entity, params, status) => {
    const current = status === 'unreadable' ? null : { id: '5', name: 'Spring sale', status };
    await expect(run(entity, params, current).result).resolves.toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
  });

  it.each(['CAMPAIGN', 'AD_SET', 'AD'])('activating a %s that Meta cannot read is refused, without a preview token', async (entity) => {
    const { deps, result } = run(entity, { status: 'ACTIVE' }, null);
    await expect(result).rejects.toThrow(`Could not read the current status of ${entity} 5, so this call sent nothing to Meta. Try again.`);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it.each(['CAMPAIGN', 'AD_SET', 'AD'])('activating a %s from another ad account gets the account message, not "Try again"', async (entity) => {
    const { deps, result } = run(entity, { status: 'ACTIVE' }, null, 'ACCOUNT_SCOPE_REFUSED: 5 is not in ad account 111.');
    await expect(result).rejects.toThrow('Not prepared, nothing was sent to Meta: ACCOUNT_SCOPE_REFUSED: 5 is not in ad account 111.');
    expect(deps.dispatch).not.toHaveBeenCalled();
  });
});
