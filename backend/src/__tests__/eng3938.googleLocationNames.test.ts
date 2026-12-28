import { describeGoogleConstants } from '../mcp/googleConstantNames';
import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';

const CID = '1234567890';
const BUDGET = `customers/${CID}/campaignBudgets/1`;
const create = {
  customer_id: CID, entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Spring', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'TARGET_SPEND', location_target_ids: [1020610, 2840],
};
// As Google answered on 2026-12-28: not in the order asked, ids as text.
const geo = [{ geoTargetConstant: { id: '2840', canonicalName: 'United States' } }, { geoTargetConstant: { id: '1020610', canonicalName: 'Springfield,Missouri,United States' } }];
const deps = (query: jest.Mock) => ({
  assertReady: jest.fn().mockResolvedValue(undefined),
  read: jest.fn(async (_u, _c, kind) => (kind === 'budget' ? { resourceName: BUDGET, name: 'Spring', amountMicros: 2_000_000, explicitlyShared: false, referenceCount: 0 } : null)),
  query, dispatch: jest.fn().mockResolvedValue({ success: false, code: 400, error: 'stop here' }),
  spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => 1000, consumedTokens: new Map(),
}) as unknown as GoogleToolkitWriteDeps & { dispatch: jest.Mock };

describe('ENG-3938: the campaign preview names its locations', () => {
  it('gives the full name and keeps the id, in the order asked', async () => {
    const query = jest.fn().mockResolvedValue(geo);
    const p: any = await executeGoogleToolkitWrite('u', create, 'USD', deps(query));
    expect(p.preview).toContain("Locations: Springfield,Missouri,United States (1020610); United States (2840) — people in, or showing interest in, these locations (Google's default).");
    expect(query).toHaveBeenCalledWith('u', CID, 'SELECT geo_target_constant.id, geo_target_constant.canonical_name FROM geo_target_constant WHERE geo_target_constant.id IN (1020610, 2840)');
  });

  it('refuses an id Google does not know, before the preview', async () => {
    const d = deps(jest.fn().mockResolvedValue(geo));
    await expect(executeGoogleToolkitWrite('u', { ...create, location_target_ids: [2840, 99999999] }, 'USD', d)).rejects.toThrow('Google does not know the location id 99999999.');
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('shows the ids when the names cannot be read, and that approval still counts once they can', async () => {
    const query = jest.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValue(geo);
    const d = deps(query);
    const p: any = await executeGoogleToolkitWrite('u', create, 'USD', d);
    expect(p.preview).toContain('Locations: 1020610, 2840 (Google location ids) — people in');
    await executeGoogleToolkitWrite('u', { ...create, confirm: true, preview_token: p.preview_token }, 'USD', d);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when no location is set', async () => {
    const query = jest.fn();
    const p: any = await executeGoogleToolkitWrite('u', { ...create, location_target_ids: undefined }, 'USD', deps(query));
    expect(p.preview).toContain('Locations: none set');
    expect(query).not.toHaveBeenCalled();
  });

  it('names languages too, and a row without a name shows its id', async () => {
    const rows = [{ languageConstant: { id: '1000', name: 'English' } }, { languageConstant: { id: '1003' } }];
    expect(await describeGoogleConstants('language', [1000, 1003], async () => rows)).toBe('English (1000); 1003');
    await expect(describeGoogleConstants('language', [1000, 7, 8], async () => rows)).rejects.toThrow('Google does not know the language ids 7, 8.');
  });
});
