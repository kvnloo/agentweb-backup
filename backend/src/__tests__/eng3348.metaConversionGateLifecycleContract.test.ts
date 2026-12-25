/**
 * ENG-3348 (child of ENG-2912) — contract tests for the Zoma Meta conversion gate
 * (metaToolkitConversionGate) and lifecycle COPY (metaToolkitLifecycle). All Meta I/O is
 * injected; nothing here touches the network or an ad account.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { assertOptimisationEventConfigured, eventNamesFromStats, type ConversionLookup } from '../mcp/metaToolkitConversionGate';
import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

function lookup(over: Partial<ConversionLookup> = {}): ConversionLookup & Record<string, jest.Mock> {
  return {
    listCustomConversions: jest.fn().mockResolvedValue([
      { id: '11', name: 'Lead form', pixel: { id: 'px1' } },
      { id: '12', name: 'Old', is_archived: true, pixel: { id: 'px1' } },
    ]),
    listPixelEventNames: jest.fn().mockResolvedValue(['Purchase', 'BookedCall']),
    ...over,
  } as any;
}

async function refusal(p: Promise<unknown>): Promise<MetaToolkitRefusal> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(MetaToolkitRefusal);
  return err as MetaToolkitRefusal;
}

describe('ENG-3348 conversion gate', () => {
  it('passes standard events and empty input without any Meta lookup', async () => {
    const l = lookup();
    await expect(assertOptimisationEventConfigured({ pixel_id: 'px1', custom_event_type: 'LEAD' }, l)).resolves.toBeUndefined();
    await expect(assertOptimisationEventConfigured(undefined, l)).resolves.toBeUndefined();
    expect(l.listCustomConversions).not.toHaveBeenCalled();
    expect(l.listPixelEventNames).not.toHaveBeenCalled();
  });

  it('allows a live custom conversion on its own pixel and a fired pixel custom event', async () => {
    const l = lookup();
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: 11, pixel_id: 'px1' }, l)).resolves.toBeUndefined();
    await expect(assertOptimisationEventConfigured({ pixel_id: 'px1', custom_event_type: 'other', custom_event_str: ' BookedCall ' }, l)).resolves.toBeUndefined();
    expect(l.listPixelEventNames).toHaveBeenCalledWith('px1');
  });

  it.each([
    [{ custom_conversion_id: '99' }, /not configured in this ad account/],
    [{ custom_conversion_id: '12' }, /archived/],
    [{ custom_conversion_id: '11', pixel_id: 'px2' }, /on pixel px1, not pixel px2/],
    [{ custom_event_type: 'OTHER', custom_event_str: 'BookedCall' }, /needs the pixel_id/],
    [{ pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'Never' }, /has not reported a "Never" event/],
  ])('refuses unverified config %j with a structured refusal', async (promoted, msg) => {
    const err = await refusal(assertOptimisationEventConfigured(promoted, lookup()));
    expect(err.message).toMatch(msg);
  });

  it('a failed Meta lookup is "could not check", never a pass', async () => {
    const l = lookup({ listCustomConversions: jest.fn().mockRejectedValue(new Error('(#17) rate limit')) });
    const err = await refusal(assertOptimisationEventConfigured({ custom_conversion_id: '11' }, l));
    expect(err.message).toMatch(/Could not check.*rate limit.*Nothing was sent/);
    const l2 = lookup({ listPixelEventNames: jest.fn().mockRejectedValue('pixel not in account') });
    const err2 = await refusal(assertOptimisationEventConfigured({ pixel_id: 'px9', custom_event_type: 'OTHER', custom_event_str: 'X' }, l2));
    expect(err2.message).toMatch(/Could not check.*pixel not in account/);
  });

  it('eventNamesFromStats dedupes and tolerates malformed bodies', () => {
    expect(eventNamesFromStats({ data: [{ data: [{ value: 'A' }, { value: '' }, { value: 3 }] }, { data: [{ value: 'A' }, { value: 'B' }] }, {}] })).toEqual(['A', 'B']);
    expect(eventNamesFromStats(null)).toEqual([]);
    expect(eventNamesFromStats({ data: 'x' })).toEqual([]);
  });
});

const NOW = 1_800_000_000_000;
function makeDeps(over: Partial<MetaToolkitLifecycleDeps> = {}) {
  const nodes: Record<string, any> = {
    '900': { id: '900', name: 'Spring', status: 'ACTIVE' },
    '901': { id: '901', status: 'PAUSED' },
  };
  const deps: MetaToolkitLifecycleDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }]),
    readNode: jest.fn(async (_u, _a, _e, id) => (nodes[id] ? { ...nodes[id] } : null)),
    recentSpend: jest.fn().mockResolvedValue(5),
    archive: jest.fn(), remove: jest.fn(),
    copy: jest.fn().mockResolvedValue({ copiedId: '901', childIds: [] }),
    secret: () => 's', now: () => NOW, consumedTokens: new Map(),
    ...over,
  };
  return { deps, nodes };
}
const copyArgs = (extra: any = {}) => ({ entity_type: 'CAMPAIGN', action: 'COPY', account_id: '111', campaign_id: '900', ...extra });
async function confirmCopy(deps: MetaToolkitLifecycleDeps, a = copyArgs()) {
  const preview: any = await executeMetaToolkitLifecycle('u1', a, deps);
  expect(preview.status).toBe('PREVIEW');
  expect(preview.preview).toMatch(/PAUSED/);
  return executeMetaToolkitLifecycle('u1', { ...a, confirm: true, preview_token: preview.preview_token }, deps);
}

describe('ENG-3348 lifecycle COPY contract', () => {
  it('COPY of a spending entity needs no spend override and confirms only a PAUSED read-back', async () => {
    const { deps } = makeDeps();
    const res: any = await confirmCopy(deps);
    expect(deps.recentSpend).not.toHaveBeenCalled();
    expect(res).toMatchObject({ success: true, verification: 'CONFIRMED', id: '901', source_id: '900', status: 'PAUSED' });
  });

  it('a copy that reads back ACTIVE is MISMATCH, not success', async () => {
    const { deps, nodes } = makeDeps();
    nodes['901'].status = 'ACTIVE';
    expect(await confirmCopy(deps)).toMatchObject({ success: false, verification: 'MISMATCH' });
  });

  it('no copied id after a non-Meta error is UNCONFIRMED; a Meta error with no copy is FAILED', async () => {
    const { deps } = makeDeps({ copy: jest.fn().mockRejectedValue(new Error('socket hang up')) });
    expect(await confirmCopy(deps)).toMatchObject({ success: false, verification: 'UNCONFIRMED', meta_message: 'socket hang up' });
    const metaErr = Object.assign(new Error('Invalid parameter'), { response: { status: 400 } });
    const { deps: d2 } = makeDeps({ copy: jest.fn().mockRejectedValue(metaErr) });
    expect(await confirmCopy(d2)).toMatchObject({ status: 'FAILED', success: false });
  });

  it('expired, reused or foreign-user tokens never execute the copy', async () => {
    let now = NOW;
    const { deps } = makeDeps({ now: () => now });
    const preview: any = await executeMetaToolkitLifecycle('u1', copyArgs(), deps);
    const confirm = { ...copyArgs(), confirm: true, preview_token: preview.preview_token };
    expect(await executeMetaToolkitLifecycle('u2', confirm, deps)).toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(await executeMetaToolkitLifecycle('u1', confirm, deps)).toMatchObject({ verification: 'CONFIRMED' });
    expect(await executeMetaToolkitLifecycle('u1', confirm, deps)).toMatchObject({ verification: 'CONFIRMED', replayed: true });
    expect(deps.copy).toHaveBeenCalledTimes(1);
    const p2: any = await executeMetaToolkitLifecycle('u1', copyArgs(), deps);
    now += 24 * 60 * 60 * 1000;
    expect(await executeMetaToolkitLifecycle('u1', { ...copyArgs(), confirm: true, preview_token: p2.preview_token }, deps)).toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(deps.copy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [copyArgs({ campaign_id: 'act_900' }), /requires campaign_id/],
    [copyArgs({ params: { status_option: 'ACTIVE' } }), /always created PAUSED/],
    [copyArgs({ params: { deep_copy: 'yes' } }), /deep_copy must be true or false/],
    [copyArgs({ params: { name: 'x' } }), /Not allowed: name/],
    [{ ...copyArgs(), entity_type: 'AD_SET', ad_set_id: '900', params: { campaign_id: 'abc' } }, /params.campaign_id must be a numeric id/],
  ])('malformed input is refused before any Meta call (%#)', async (a, msg) => {
    const { deps } = makeDeps();
    const err = await refusal(executeMetaToolkitLifecycle('u1', a, deps));
    expect(err.message).toMatch(msg);
    expect(deps.readNode).not.toHaveBeenCalled();
    expect(deps.copy).not.toHaveBeenCalled();
  });

  it('a missing copy destination is refused with nothing changed', async () => {
    const { deps } = makeDeps();
    const err = await refusal(executeMetaToolkitLifecycle('u1', { ...copyArgs(), entity_type: 'AD_SET', ad_set_id: '900', campaign_id: '555' }, deps));
    expect(err.message).toMatch(/destination CAMPAIGN 555 was not found/);
    expect(deps.copy).not.toHaveBeenCalled();
  });
});
