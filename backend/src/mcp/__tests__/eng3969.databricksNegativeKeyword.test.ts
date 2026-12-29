/** ENG-3969: from Databricks, an agent could remove a negative Google keyword without the user's approval. Real Google tool and approval check; only Google is fake. */
import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../googleToolkitWrites';
import { databricksApprovalMissing, withDatabricksApprovalLink } from '../zomaDatabricksApproval';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const CID = '1234567890';
const KEYWORD = `customers/${CID}/adGroupCriteria/66~501`;
const remove = { customer_id: CID, entity_type: 'KEYWORD', action: 'REMOVE', criterion_resource_name: KEYWORD };

function google(negative: boolean | undefined) {
  const dispatch = jest.fn(async () => ({ success: true }));
  const deps = {
    assertReady: async () => undefined,
    read: async () => (dispatch.mock.calls.length ? null : { resourceName: KEYWORD, text: 'free', matchType: 'BROAD', status: 'ENABLED', negative, adGroup: `customers/${CID}/adGroups/66` }),
    dispatch, spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(), shadowClassify: () => undefined, youtubeRulesOn: () => false,
  } as unknown as GoogleToolkitWriteDeps;
  return { dispatch, run: (args: object): Promise<any> => executeGoogleToolkitWrite('u1', args, 'USD', deps) };
}
const onDatabricks = (preview: unknown): any => withDatabricksApprovalLink(preview, 'u1', 'google_ads_remove', {
  now: () => NOW, backendUrl: () => 'https://api.example.test', secret: () => 'test-secret',
});

it.each([true, undefined])('negative: %s, the user has to approve in the browser', async (negative) => {
  const result = onDatabricks(await google(negative).run(remove));
  expect(result.approval_required).toBe(true);
  expect(result.approval_url).toContain('/api/zoma/approve?d=');
  expect(result.approval_code).toBeUndefined();
});

it('a normal keyword: the preview carries the code', async () => {
  const result = onDatabricks(await google(false).run(remove));
  expect(result.approval_required).toBe(false);
  expect(result.approval_code).toMatch(/^ZA-/);
});

it('the confirm is stopped without an approval code, and the code of a normal keyword lets it run', async () => {
  const confirm = (preview: any) => ({ ...remove, confirm: true, preview_token: preview.preview_token });
  const missing = (preview: any, code?: string) => databricksApprovalMissing('u1', 'google_ads_remove', confirm(preview), code, { secret: () => 'test-secret' });
  const [negative, normal] = [google(true), google(false)];
  expect(missing(await negative.run(remove))).toBe(true);
  const preview = onDatabricks(await normal.run(remove));
  expect(missing(preview)).toBe(true);
  expect(missing(preview, preview.approval_code)).toBe(false);
  expect(await normal.run(confirm(preview))).toMatchObject({ success: true, verification: 'CONFIRMED' });
  expect(normal.dispatch).toHaveBeenCalledTimes(1);
});
