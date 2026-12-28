/**
 * ENG-3830: Meta takes any id for a campaign, ad set or ad. The id of another kind is refused before a preview, so nobody approves
 * "delete this ad" and loses the campaign. The fake Graph answers like the real one did on 2026-12-26: a field the object's kind doesn't
 * have is a (#100) "nonexisting field".
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => ({ ...jest.requireActual('../mcp/zomaOnboarding'), assertZomaWriteReady: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { readOwnedMetaNode } from '../services/agentMode/metaToolkitLifecycleGraph';

const OWN_FIELDS: Record<string, string[]> = {
  CAMPAIGN: ['objective', 'bid_strategy'], AD_SET: ['campaign_id', 'bid_strategy'], AD: ['campaign_id', 'adset_id'],
};
const IDS = { CAMPAIGN: '10', AD_SET: '20', AD: '30' } as const;
const FIELD = { CAMPAIGN: 'campaign_id', AD_SET: 'ad_set_id', AD: 'ad_id' } as const;
const KINDS = ['CAMPAIGN', 'AD_SET', 'AD'] as const;
const WRONG = KINDS.flatMap((sentAs) => KINDS.filter((k) => k !== sentAs).map((is) => [sentAs, is] as const));

const get = jest.fn(async (url: string, { params }: any) => {
  const id = url.split('/').pop()!;
  const kind = KINDS.find((k) => IDS[k] === id || `${IDS[k]}1` === id)!;
  const known = ['id', 'name', 'status', 'effective_status', 'account_id', ...OWN_FIELDS[kind]];
  const bad = params.fields.split(',').find((f: string) => !known.includes(f));
  if (bad) throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: { code: 100, message: `(#100) Tried accessing nonexisting field (${bad})` } } } });
  return { data: { id, name: `the ${kind}`, status: 'PAUSED', account_id: '111' } };
});
const readNode: MetaToolkitLifecycleDeps['readNode'] = (_u, accountId, entity, id) =>
  readOwnedMetaNode({ http: { get, post: jest.fn() }, accountId, accessToken: 'tok' }, entity, id);
const shared = {
  assertReady: async () => undefined,
  listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }] as any,
  secret: () => 's', now: () => 1_800_000_000_000,
};

const lifecycle = (args: any, over: Partial<MetaToolkitLifecycleDeps> = {}): Promise<any> => executeMetaToolkitLifecycle('u1', { account_id: '111', ...args }, {
  ...shared, readNode, recentSpend: async () => 0, archive: jest.fn(), remove: jest.fn(), copy: jest.fn(), consumedTokens: new Map(), ...over,
});

function update(entity: (typeof KINDS)[number], id: string, over: Partial<MetaToolkitWriteDeps> = {}): Promise<any> {
  return executeMetaToolkitWrite('u1', { entity_type: entity, action: 'UPDATE', account_id: '111', [FIELD[entity]]: id, params: { status: 'PAUSED' } }, {
    ...shared,
    previewMoney: async (_u, _a, params) => ({ params, currency: 'USD', confirmation: '' }),
    preview: async () => ({ success: true, awaitingUserConfirmation: true, summary: 'UPDATE', metaWriteDispatch: {} }),
    dispatch: jest.fn(), spendCeilingPolicy: () => null, consumedTokens: new Map(),
    readBack: async () => { throw new Error('(#100) Tried accessing nonexisting field'); },
    readEntity: readNode, ...over,
  } as MetaToolkitWriteDeps);
}

describe.each(WRONG)('sent as %s, but the id is of a %s', (sentAs, is) => {
  it.each(['ARCHIVE', 'DELETE', 'COPY'])('%s is refused before a preview', async (action) => {
    await expect(lifecycle({ entity_type: sentAs, action, [FIELD[sentAs]]: IDS[is] })).rejects.toThrow(`${sentAs} ${IDS[is]} was not found in ad account 111. Nothing was changed.`);
  });
  it('UPDATE is refused before a preview', async () => {
    await expect(update(sentAs, IDS[is])).rejects.toThrow(`${sentAs} ${IDS[is]} was not found in ad account 111. Nothing was changed.`);
  });
});

it.each(KINDS)('the right id of a %s still gives a preview', async (entity) => {
  for (const action of ['ARCHIVE', 'DELETE', 'COPY']) {
    expect(await lifecycle({ entity_type: entity, action, [FIELD[entity]]: IDS[entity] })).toMatchObject({ status: 'PREVIEW', preview: expect.stringContaining(`"the ${entity}"`) });
  }
  expect((await update(entity, IDS[entity])).status).toBe('PREVIEW');
});

it('an UPDATE goes on without the current values when Meta cannot be read, and asks nothing more when it can', async () => {
  expect((await update('AD', '30', { readEntity: async () => { throw new Error('503'); } })).status).toBe('PREVIEW');
  const readEntity = jest.fn();
  await update('AD', '30', { readBack: async () => ({ id: '30', status: 'ACTIVE' }), readEntity });
  expect(readEntity).not.toHaveBeenCalled();
});

it('a COPY into the wrong kind of object is refused', async () => {
  await expect(lifecycle({ entity_type: 'AD', action: 'COPY', ad_id: '30', params: { adset_id: '10' } })).rejects.toThrow('destination AD_SET 10 was not found');
  await expect(lifecycle({ entity_type: 'AD_SET', action: 'COPY', ad_set_id: '20', params: { campaign_id: '201' } })).rejects.toThrow('destination CAMPAIGN 201 was not found');
});

it('an AD COPY with a top-level ad_set_id goes to that ad set, and params.adset_id wins', async () => {
  const copy = jest.fn().mockResolvedValue({ copiedId: '301', childIds: [] });
  const consumedTokens = new Map();
  const args = { entity_type: 'AD', action: 'COPY', ad_id: '30', ad_set_id: '201' };
  const preview = await lifecycle(args, { copy, consumedTokens });
  expect(preview.preview).toContain('into ad set "the AD_SET" (id 201)');
  await lifecycle({ ...args, confirm: true, preview_token: preview.preview_token }, { copy, consumedTokens });
  expect(copy).toHaveBeenCalledWith('u1', '111', 'AD', '30', expect.objectContaining({ adset_id: '201' }));
  expect((await lifecycle({ ...args, params: { adset_id: '20' } })).preview).toContain('(id 20)');
});
