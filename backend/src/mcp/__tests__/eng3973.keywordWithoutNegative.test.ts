/** ENG-3973: Google's raw answer for a keyword without a usable `negative` field counted as a normal keyword, so a Databricks agent could remove it without the user's approval. */
import { executeGoogleToolkitWrite, mapGoogleReadRow, mapGoogleReadRows, type GoogleToolkitWriteDeps } from '../googleToolkitWrites';
import { withDatabricksApprovalLink } from '../zomaDatabricksApproval';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const CID = '1234567890';
const KEYWORD = `customers/${CID}/adGroupCriteria/66~501`;
const row = (fields: object) => ({ adGroupCriterion: { resourceName: KEYWORD, keyword: { text: 'free', matchType: 'BROAD' }, status: 'ENABLED', adGroup: `customers/${CID}/adGroups/66`, ...fields } });

function preview(fields: object, args: object = { action: 'REMOVE' }): Promise<any> {
  const deps = {
    assertReady: async () => undefined,
    read: async (_user: string, _cid: string, kind: any) => mapGoogleReadRow(kind, row(fields)),
    dispatch: async () => { throw new Error('a preview must not change anything'); },
    spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(), shadowClassify: () => undefined, youtubeRulesOn: () => false,
  } as unknown as GoogleToolkitWriteDeps;
  return executeGoogleToolkitWrite('u1', { customer_id: CID, entity_type: 'KEYWORD', criterion_resource_name: KEYWORD, ...args }, 'USD', deps);
}
const onDatabricks = (result: unknown): any => withDatabricksApprovalLink(result, 'u1', 'google_ads_remove', {
  now: () => NOW, backendUrl: () => 'https://api.example.test', secret: () => 'test-secret',
});

it.each([
  ['left out', {}], ['null', { negative: null }], ['the text "false"', { negative: 'false' }], ['0', { negative: 0 }], ['true', { negative: true }],
])('negative is %s: the user has to approve in the browser', async (_name, fields) => {
  const result = onDatabricks(await preview(fields));
  expect(result.approval_required).toBe(true);
  expect(result.approval_url).toContain('/api/zoma/approve?d=');
  expect(result.approval_code).toBeUndefined();
});

it('negative is false: the preview still carries the code', async () => {
  const result = onDatabricks(await preview({ negative: false }));
  expect(result.approval_required).toBe(false);
  expect(result.approval_code).toMatch(/^ZA-/);
});

it('the preview text is the same as for a normal keyword', async () => {
  expect((await preview({})).preview).toBe((await preview({ negative: false })).preview);
});

it('a keyword without the field can still be paused', async () => {
  expect(await preview({}, { action: 'UPDATE', status: 'PAUSED' })).toMatchObject({ preview_token: expect.any(String) });
});

it('in the keyword list of an ad group, a keyword without the field still counts as normal', () => {
  expect(mapGoogleReadRows('ad_group_keywords', [row({})])).toMatchObject([{ text: 'free', negative: false }]);
});
