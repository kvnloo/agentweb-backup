/**
 * ENG-3462 — metaToolkitWriteSurface.ts routing predicates and metaToolkitLifecycle.ts guard
 * contract (ARCHIVE / DELETE / COPY).
 *
 * eng2922, eng3339, eng3348 and eng3262 cover the main preview → confirm paths. This file covers
 * the edges: which calls the two routing predicates send to which guard, the order of the
 * checks that run before anything is read or changed, what a preview token is bound to, and the
 * result returned for each read-back outcome.
 *
 * Every dependency is an injected jest mock. Nothing here reaches Meta, Stripe or a database.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import {
  GUARDED_WRITE_ACTIONS,
  GUARDED_WRITE_ENTITIES,
  LIFECYCLE_WRITE_ACTIONS,
  isGuardedWriteRequest,
  isLifecycleWriteRequest,
} from '../mcp/metaToolkitWriteSurface';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { PREVIEW_TOKEN_TTL_MS } from '../mcp/zomaWriteGuard';

const TOOL = 'call_meta_marketing_api';
const NOW = 1_800_000_000_000;
const account = (scopes: string[] = ['ads_read', 'ads_management']) => ({
  platform: 'meta', account_id: 'act_111',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: scopes },
});

function makeDeps(over: Partial<MetaToolkitLifecycleDeps> = {}) {
  const nodes: Record<string, any> = {
    '900': { id: '900', name: 'Spring', status: 'PAUSED', effective_status: 'PAUSED' },
    '901': { id: '901', name: 'Copy', status: 'PAUSED', effective_status: 'PAUSED' },
    '910': { id: '910', name: 'Summer', status: 'PAUSED', effective_status: 'PAUSED' },
    '700': { id: '700', name: 'Destination', status: 'ACTIVE' },
  };
  const clock = { now: NOW };
  const deps: MetaToolkitLifecycleDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account()]),
    readNode: jest.fn(async (_u, _a, _e, id) => (nodes[id] ? { ...nodes[id] } : null)),
    recentSpend: jest.fn().mockResolvedValue(0),
    archive: jest.fn(async (_u, _a, _e, id) => { nodes[id].status = 'ARCHIVED'; }),
    remove: jest.fn(async (_u, _a, _e, id) => { nodes[id].status = 'DELETED'; }),
    copy: jest.fn().mockResolvedValue({ copiedId: '901', childIds: [] }),
    secret: () => 'test-secret',
    now: () => clock.now,
    consumedTokens: new Map(),
    shadowClassify: jest.fn(),
    ...over,
  };
  const mock = deps as unknown as Record<string, jest.Mock>;
  const mutations = () => mock.archive.mock.calls.length + mock.remove.mock.calls.length + mock.copy.mock.calls.length;
  return { deps, nodes, mock, clock, mutations };
}

const args = (action: unknown, extra: any = {}) => ({ entity_type: 'CAMPAIGN', action, account_id: '111', campaign_id: '900', ...extra });
const run = (deps: MetaToolkitLifecycleDeps, a: any, userId = 'u1'): Promise<any> => executeMetaToolkitLifecycle(userId, a, deps);
async function preview(deps: MetaToolkitLifecycleDeps, a: any): Promise<string> {
  const p = await run(deps, a);
  expect(p.status).toBe('PREVIEW');
  return p.preview_token;
}

describe('ENG-3462 write-surface routing predicates', () => {
  it('the guarded surface is exactly three entities, two edit actions and three lifecycle actions', () => {
    expect([...GUARDED_WRITE_ENTITIES]).toEqual(['CAMPAIGN', 'AD_SET', 'AD']);
    expect([...GUARDED_WRITE_ACTIONS]).toEqual(['CREATE', 'UPDATE']);
    expect([...LIFECYCLE_WRITE_ACTIONS]).toEqual(['ARCHIVE', 'DELETE', 'COPY']);
  });

  const entities = [...GUARDED_WRITE_ENTITIES];
  it.each(entities.flatMap((e) => GUARDED_WRITE_ACTIONS.map((a) => [e, a] as const)))('%s %s goes to the write guard only', (entity_type, action) => {
    expect(isGuardedWriteRequest(TOOL, { entity_type, action })).toBe(true);
    expect(isLifecycleWriteRequest(TOOL, { entity_type, action })).toBe(false);
  });

  it.each(entities.flatMap((e) => LIFECYCLE_WRITE_ACTIONS.map((a) => [e, a] as const)))('%s %s goes to the lifecycle guard only', (entity_type, action) => {
    expect(isLifecycleWriteRequest(TOOL, { entity_type, action })).toBe(true);
    expect(isGuardedWriteRequest(TOOL, { entity_type, action })).toBe(false);
  });

  it.each([
    ['a read action', { entity_type: 'CAMPAIGN', action: 'READ' }],
    ['a lower-case action', { entity_type: 'CAMPAIGN', action: 'delete' }],
    ['a padded action', { entity_type: 'CAMPAIGN', action: ' DELETE' }],
    ['a missing action', { entity_type: 'CAMPAIGN' }],
    ['a null action', { entity_type: 'CAMPAIGN', action: null }],
    ['an inherited-name action', { entity_type: 'CAMPAIGN', action: 'constructor' }],
    ['an entity outside the surface', { entity_type: 'CREATIVE', action: 'DELETE' }],
    ['a lower-case entity', { entity_type: 'campaign', action: 'CREATE' }],
    ['a missing entity', { action: 'CREATE' }],
    ['empty arguments', {}],
    ['null arguments', null],
    ['undefined arguments', undefined],
    ['string arguments', 'CAMPAIGN DELETE'],
  ])('%s matches neither predicate', (_label, a) => {
    expect(isGuardedWriteRequest(TOOL, a)).toBe(false);
    expect(isLifecycleWriteRequest(TOOL, a)).toBe(false);
  });

  it.each(['', 'call_meta_marketing_api ', 'CALL_META_MARKETING_API', 'meta_ads_delete', 'call_google_ads_api'])('tool name %p matches neither predicate, whatever the arguments', (tool) => {
    expect(isGuardedWriteRequest(tool, { entity_type: 'CAMPAIGN', action: 'CREATE' })).toBe(false);
    expect(isLifecycleWriteRequest(tool, { entity_type: 'CAMPAIGN', action: 'DELETE' })).toBe(false);
  });

  it('a one-element array is classified by its text, so it cannot slip past the guard as "not a write"', () => {
    expect(isLifecycleWriteRequest(TOOL, { entity_type: ['CAMPAIGN'], action: ['DELETE'] })).toBe(true);
    expect(isGuardedWriteRequest(TOOL, { entity_type: ['AD'], action: ['CREATE'] })).toBe(true);
    expect(isLifecycleWriteRequest(TOOL, { entity_type: 'CAMPAIGN', action: ['DELETE', 'COPY'] })).toBe(false);
  });
});

describe('ENG-3462 lifecycle: checks that run before anything is read', () => {
  it.each([
    ['no arguments', undefined],
    ['null arguments', null],
    ['an entity outside the surface', { entity_type: 'CREATIVE', action: 'DELETE', account_id: '111', creative_id: '900' }],
    ['a numeric (non-string) id', args('DELETE', { campaign_id: 900 })],
    ['an act_-prefixed id', args('DELETE', { campaign_id: 'act_900' })],
    ['a padded id', args('DELETE', { campaign_id: '900 ' })],
    ['an empty id', args('DELETE', { campaign_id: '' })],
    ['the wrong id field for the entity', { entity_type: 'AD_SET', action: 'ARCHIVE', account_id: '111', campaign_id: '900' }],
    ['a client_id', args('ARCHIVE', { client_id: 'org-2' })],
    ['params on ARCHIVE', args('ARCHIVE', { params: { name: 'x' } })],
    ['params on DELETE', args('DELETE', { params: { status_option: 'PAUSED' } })],
    ['a CAMPAIGN COPY with a destination', args('COPY', { params: { campaign_id: '700' } })],
    ['an AD COPY into a campaign', { entity_type: 'AD', action: 'COPY', account_id: '111', ad_id: '900', params: { campaign_id: '700' } }],
    ['an AD COPY with deep_copy', { entity_type: 'AD', action: 'COPY', account_id: '111', ad_id: '900', params: { deep_copy: true } }],
    ['a lower-case status_option', args('COPY', { params: { status_option: 'paused' } })],
    ['status_option ACTIVE', args('COPY', { params: { status_option: 'ACTIVE' } })],
    ['a string deep_copy', args('COPY', { params: { deep_copy: 'true' } })],
    ['a numeric params.campaign_id', { entity_type: 'AD_SET', action: 'COPY', account_id: '111', ad_set_id: '900', params: { campaign_id: 700 } }],
    ['a non-numeric params.adset_id', { entity_type: 'AD', action: 'COPY', account_id: '111', ad_id: '900', params: { adset_id: '700; DROP' } }],
    ['a string confirm_recent_spend', args('DELETE', { confirm_recent_spend: 'true' })],
    ['a numeric confirm_recent_spend', args('ARCHIVE', { confirm_recent_spend: 1 })],
  ])('%s is refused with no dependency touched', async (_label, a) => {
    const { deps, mock, mutations } = makeDeps();
    await expect(run(deps, a)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(mock.assertReady).not.toHaveBeenCalled();
    expect(mock.listAccounts).not.toHaveBeenCalled();
    expect(mock.readNode).not.toHaveBeenCalled();
    expect(mock.recentSpend).not.toHaveBeenCalled();
    expect(mutations()).toBe(0);
  });

  it('params given as an array, or with only undefined values, count as no params', async () => {
    const { deps } = makeDeps();
    expect((await run(deps, args('ARCHIVE', { params: ['status'] }))).status).toBe('PREVIEW');
    expect((await run(deps, args('DELETE', { params: { name: undefined } }))).status).toBe('PREVIEW');
  });

  it('a readiness failure that is not a "not ready" refusal is passed up unchanged, and stops before any read', async () => {
    const boom = new Error('dynamo timeout');
    const { deps, mock } = makeDeps({ assertReady: jest.fn().mockRejectedValue(boom) });
    await expect(run(deps, args('DELETE'))).rejects.toBe(boom);
    expect(mock.listAccounts).not.toHaveBeenCalled();
    expect(mock.readNode).not.toHaveBeenCalled();
  });

  it('a connection without ads_management is refused before the node or its spend is read', async () => {
    const { deps, mock } = makeDeps({ listAccounts: jest.fn().mockResolvedValue([account(['ads_read'])]) });
    await expect(run(deps, args('ARCHIVE'))).rejects.toThrow(/ads_management/);
    expect(mock.readNode).not.toHaveBeenCalled();
    expect(mock.recentSpend).not.toHaveBeenCalled();
  });

  it('an account id that is not among the connected accounts is refused the same way', async () => {
    const { deps, mock } = makeDeps();
    await expect(run(deps, args('ARCHIVE', { account_id: '222' }))).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(mock.readNode).not.toHaveBeenCalled();
  });

  it('a failed node read is passed up and nothing is changed', async () => {
    const { deps, mutations } = makeDeps({ readNode: jest.fn().mockRejectedValue(new Error('graph 500')) });
    await expect(run(deps, args('DELETE'))).rejects.toThrow('graph 500');
    expect(mutations()).toBe(0);
  });
});

describe('ENG-3462 lifecycle: preview and confirmation', () => {
  it.each(['ARCHIVE', 'DELETE', 'COPY'])('%s: only confirm === true can apply; a truthy value with a valid token is another preview', async (action) => {
    const { deps, mutations } = makeDeps();
    const token = await preview(deps, args(action));
    for (const confirm of ['true', 1, 'yes', {}, [], null, false]) {
      const again = await run(deps, { ...args(action), confirm, preview_token: token });
      expect(again).toMatchObject({ status: 'PREVIEW', success: false });
    }
    expect(mutations()).toBe(0);
    expect(deps.consumedTokens.size).toBe(0);
    expect(await run(deps, { ...args(action), confirm: true, preview_token: token })).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(mutations()).toBe(1);
  });

  it('a preview states that nothing changed and carries a 15-minute expiry', async () => {
    const { deps } = makeDeps();
    const p = await run(deps, args('DELETE'));
    expect(p.preview).toMatch(/^PREVIEW — nothing has changed yet\./);
    expect(p.preview).toContain('This cannot be undone');
    expect(p.preview).toContain('CAMPAIGN "Spring" (id 900, status PAUSED, effective PAUSED)');
    expect(p.expires_at).toBe(new Date(NOW + PREVIEW_TOKEN_TTL_MS).toISOString());
    expect(PREVIEW_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
  });

  it.each([
    ['a different action', args('ARCHIVE'), args('DELETE')],
    ['a different entity id', args('DELETE'), args('DELETE', { campaign_id: '910' })],
    ['COPY turned into a deep copy', args('COPY'), args('COPY', { params: { deep_copy: true } })],
    ['a different copy destination',
      { entity_type: 'AD_SET', action: 'COPY', account_id: '111', ad_set_id: '900' },
      { entity_type: 'AD_SET', action: 'COPY', account_id: '111', ad_set_id: '900', params: { campaign_id: '700' } }],
  ])('a token approved for one call does not confirm %s', async (_label, approved, attempted) => {
    const { deps, mutations } = makeDeps();
    const token = await preview(deps, approved);
    const out = await run(deps, { ...attempted, confirm: true, preview_token: token });
    expect(out).toMatchObject({ status: 'PREVIEW_MISMATCH', success: false });
    expect(out.note).toContain('Nothing was sent');
    expect(out.preview_token).not.toBe(token);
    expect(mutations()).toBe(0);
    expect(deps.consumedTokens.size).toBe(0);
  });

  it('a token does not confirm once the entity status changed after the preview', async () => {
    const { deps, nodes, mutations } = makeDeps();
    const token = await preview(deps, args('DELETE'));
    nodes['900'].status = 'ACTIVE';
    expect(await run(deps, { ...args('DELETE'), confirm: true, preview_token: token })).toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(mutations()).toBe(0);
  });

  it.each([
    ['garbage', 'not-a-token'], ['empty', ''], ['a number', 12345], ['an object', { token: 'x' }],
    ['a well-formed token with a wrong signature', `v1.${NOW + 60_000}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`],
  ])('a preview_token that is %s is PREVIEW_MISMATCH and sends nothing', async (_label, token) => {
    const { deps, mutations } = makeDeps();
    expect(await run(deps, { ...args('ARCHIVE'), confirm: true, preview_token: token })).toMatchObject({ status: 'PREVIEW_MISMATCH', success: false });
    expect(mutations()).toBe(0);
  });

  it('a token works until its expiry and not at or after it', async () => {
    const late = makeDeps();
    const lateToken = await preview(late.deps, args('ARCHIVE'));
    late.clock.now = NOW + PREVIEW_TOKEN_TTL_MS;
    expect(await run(late.deps, { ...args('ARCHIVE'), confirm: true, preview_token: lateToken })).toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(late.mutations()).toBe(0);

    const inTime = makeDeps();
    const token = await preview(inTime.deps, args('ARCHIVE'));
    inTime.clock.now = NOW + PREVIEW_TOKEN_TTL_MS - 1;
    expect(await run(inTime.deps, { ...args('ARCHIVE'), confirm: true, preview_token: token })).toMatchObject({ verification: 'CONFIRMED' });
  });

  it('the fresh token inside a PREVIEW_MISMATCH confirms the call it was issued for', async () => {
    const { deps, mock } = makeDeps();
    const mismatch = await run(deps, { ...args('ARCHIVE'), confirm: true, preview_token: 'stale' });
    expect(mismatch.status).toBe('PREVIEW_MISMATCH');
    expect(await run(deps, { ...args('ARCHIVE'), confirm: true, preview_token: mismatch.preview_token })).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ARCHIVED' });
    expect(mock.archive).toHaveBeenCalledTimes(1);
  });

  it('a token issued under another signing secret does not confirm', async () => {
    const a = makeDeps();
    const token = await preview(a.deps, args('DELETE'));
    const b = makeDeps({ secret: () => 'rotated-secret' });
    expect(await run(b.deps, { ...args('DELETE'), confirm: true, preview_token: token })).toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(b.mutations()).toBe(0);
  });
});

describe('ENG-3462 lifecycle: spend guard', () => {
  it.each(['ARCHIVE', 'DELETE'] as const)('%s of a spending entity is refused even with confirm=true and a token from a no-spend preview', async (action) => {
    const { deps, mock, mutations } = makeDeps();
    const token = await preview(deps, args(action));
    mock.recentSpend.mockResolvedValue(12.5);
    await expect(run(deps, { ...args(action), confirm: true, preview_token: token })).rejects.toThrow(/spent 12\.50 \(account currency\) in the last 24 hours/);
    expect(mutations()).toBe(0);
  });

  it('confirm_recent_spend=false is the same as leaving it out', async () => {
    const { deps, mutations } = makeDeps({ recentSpend: jest.fn().mockResolvedValue(0.01) });
    await expect(run(deps, args('DELETE', { confirm_recent_spend: false }))).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(mutations()).toBe(0);
  });

  it('the override preview says the user accepted stopping a spending entity, and still needs its own token', async () => {
    const { deps, mock } = makeDeps({ recentSpend: jest.fn().mockResolvedValue(40) });
    const a = args('ARCHIVE', { confirm_recent_spend: true });
    const p = await run(deps, a);
    expect(p.status).toBe('PREVIEW');
    expect(p.preview).toContain('Spend in the last 24 hours: 40.00 (account currency).');
    expect(p.preview).toContain('The user accepted stopping it while it is spending (confirm_recent_spend).');
    expect(mock.archive).not.toHaveBeenCalled();
    expect(await run(deps, { ...a, confirm: true, preview_token: p.preview_token })).toMatchObject({ verification: 'CONFIRMED' });
  });

  it('with unreadable spend, the override preview says the check was skipped', async () => {
    const { deps } = makeDeps({ recentSpend: jest.fn().mockRejectedValue(new Error('insights 500')) });
    const p = await run(deps, args('DELETE', { confirm_recent_spend: true }));
    expect(p.preview).toContain('Recent spend could not be checked; the user accepted proceeding without that check (confirm_recent_spend).');
    expect(p.preview).not.toContain('Spend in the last 24 hours');
  });

  it('COPY never reads spend and ignores confirm_recent_spend in what it shows', async () => {
    const { deps, mock } = makeDeps({ recentSpend: jest.fn().mockResolvedValue(999) });
    const p = await run(deps, args('COPY', { confirm_recent_spend: true }));
    expect(p.status).toBe('PREVIEW');
    expect(p.preview).toContain('Status: PAUSED');
    expect(p.preview).not.toMatch(/confirm_recent_spend|Spend in the last/);
    expect(mock.recentSpend).not.toHaveBeenCalled();
  });
});

describe('ENG-3462 lifecycle: read-back result for each outcome', () => {
  async function confirmed(over: Partial<MetaToolkitLifecycleDeps>, a: any, afterPreview?: (ctx: ReturnType<typeof makeDeps>) => void) {
    const ctx = makeDeps(over);
    const token = await preview(ctx.deps, a);
    afterPreview?.(ctx);
    return { out: await run(ctx.deps, { ...a, confirm: true, preview_token: token }), ...ctx };
  }

  it('ARCHIVE confirmed: success, the new status, no meta_message', async () => {
    const { out } = await confirmed({}, args('ARCHIVE'));
    expect(out).toEqual({
      success: true, verification: 'CONFIRMED', id: '900', status: 'ARCHIVED', effective_status: 'PAUSED',
      message: 'ARCHIVE CAMPAIGN confirmed by read-back: CAMPAIGN 900 archived.',
    });
  });

  it('ARCHIVE that Meta accepted but reads back unchanged is MISMATCH, not success', async () => {
    const { out } = await confirmed({ archive: jest.fn().mockResolvedValue(undefined) }, args('ARCHIVE'));
    expect(out).toMatchObject({ success: false, verification: 'MISMATCH', status: 'PAUSED' });
    expect(out.message).toMatch(/does not match what was approved \(status PAUSED\)/);
  });

  it('ARCHIVE whose read-back fails or finds nothing is UNCONFIRMED, with a warning not to retry blindly', async () => {
    for (const readBack of [() => Promise.reject(new Error('graph down')), () => Promise.resolve(null)]) {
      const { out } = await confirmed({}, args('ARCHIVE'), ({ mock }) => mock.readNode.mockImplementationOnce(async () => ({ id: '900', status: 'PAUSED' })).mockImplementationOnce(readBack));
      expect(out).toMatchObject({ success: false, verification: 'UNCONFIRMED', status: null, effective_status: null });
      expect(out.message).toMatch(/^UNCONFIRMED: the ARCHIVE of CAMPAIGN 900 was sent, but the read-back could not confirm it\. Do not report this as done and do not retry blindly/);
    }
  });

  it('ARCHIVE that threw but reads back ARCHIVED is CONFIRMED and keeps the error text', async () => {
    const { out } = await confirmed({}, args('ARCHIVE'), ({ mock, nodes }) => mock.archive.mockImplementationOnce(async () => {
      nodes['900'].status = 'ARCHIVED';
      throw new Error('socket hang up');
    }));
    expect(out).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ARCHIVED', meta_message: 'socket hang up' });
  });

  it('a token in that error text is cut out (ENG-3728)', async () => {
    const { out } = await confirmed({}, args('ARCHIVE'), ({ mock, nodes }) => mock.archive.mockImplementationOnce(async () => {
      nodes['900'].status = 'ARCHIVED';
      throw new Error('Malformed access token EAASECRETabcdefghijklmnop22');
    }));
    expect(out).toMatchObject({ success: true, meta_message: 'Malformed access token [redacted]' });
  });

  it('ARCHIVE that threw and whose read-back also fails is UNCONFIRMED and names the error', async () => {
    const { out } = await confirmed({}, args('ARCHIVE'), ({ mock }) => {
      mock.archive.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'));
      mock.readNode.mockImplementationOnce(async () => ({ id: '900', status: 'PAUSED' })).mockRejectedValueOnce(new Error('graph down'));
    });
    expect(out).toMatchObject({ success: false, verification: 'UNCONFIRMED', meta_message: 'timeout of 30000ms exceeded' });
    expect(out.message).toContain('returned an error (timeout of 30000ms exceeded)');
  });

  it('DELETE that threw and reads back unchanged is FAILED with nothing changed', async () => {
    const { out } = await confirmed({ remove: jest.fn().mockRejectedValue(new Error('(#200) Permissions error')) }, args('DELETE'));
    expect(out).toEqual({ status: 'FAILED', success: false, message: 'Meta refused the DELETE: (#200) Permissions error. Nothing was changed.' });
  });

  it('DELETE that Meta accepted but still reads back PAUSED is MISMATCH', async () => {
    const { out } = await confirmed({ remove: jest.fn().mockResolvedValue(undefined) }, args('DELETE'));
    expect(out).toMatchObject({ success: false, verification: 'MISMATCH', status: 'PAUSED' });
  });

  it('DELETE that succeeded and is no longer readable is CONFIRMED with status DELETED', async () => {
    const { out } = await confirmed({}, args('DELETE'), ({ mock, nodes }) => mock.remove.mockImplementationOnce(async () => { delete nodes['900']; }));
    expect(out).toMatchObject({ success: true, verification: 'CONFIRMED', id: '900', status: 'DELETED' });
  });

  it('DELETE whose read-back throws is UNCONFIRMED even though the delete call returned', async () => {
    const { out } = await confirmed({}, args('DELETE'), ({ mock }) => mock.readNode.mockImplementationOnce(async () => ({ id: '900', status: 'PAUSED' })).mockRejectedValueOnce(new Error('graph down')));
    expect(out).toMatchObject({ success: false, verification: 'UNCONFIRMED', status: null });
  });

  it('a non-Error rejection is reported as text', async () => {
    const { out } = await confirmed({ archive: jest.fn().mockRejectedValue('plain string failure') }, args('ARCHIVE'));
    expect(out).toEqual({ status: 'FAILED', success: false, message: 'Meta refused the ARCHIVE: plain string failure. Nothing was changed.' });
  });

  it('COPY passes only deep_copy and the destination to the writer (never a status), and reports source and children', async () => {
    const a = { entity_type: 'AD_SET', action: 'COPY', account_id: '111', ad_set_id: '900', params: { deep_copy: true, campaign_id: '700', status_option: 'PAUSED' } };
    const { out, mock } = await confirmed({ copy: jest.fn().mockResolvedValue({ copiedId: '901', childIds: ['902', '903'] }) }, a);
    expect(mock.copy.mock.calls).toEqual([['u1', '111', 'AD_SET', '900', { deep_copy: true, campaign_id: '700', adset_id: undefined }]]);
    expect(out).toEqual({
      success: true, verification: 'CONFIRMED', id: '901', source_id: '900', child_ids: ['902', '903'], status: 'PAUSED', effective_status: 'PAUSED',
      message: 'COPY AD_SET confirmed by read-back: AD_SET 900 copied to 901 (PAUSED, 2 child objects).',
    });
  });

  it('an AD COPY reads its destination as an ad set of the same account', async () => {
    const a = { entity_type: 'AD', action: 'COPY', account_id: '111', ad_id: '900', params: { adset_id: '700' } };
    const { deps, mock } = makeDeps();
    const p = await run(deps, a);
    expect(mock.readNode.mock.calls).toEqual([['u1', '111', 'AD', '900'], ['u1', '111', 'AD_SET', '700']]);
    expect(p.preview).toContain('into ad set "Destination" (id 700)');
  });

  it('a used token cannot apply a second time, even after the first attempt failed', async () => {
    const { out, deps, mock } = await confirmed({ remove: jest.fn().mockRejectedValue(new Error('refused')) }, args('DELETE'));
    expect(out.status).toBe('FAILED');
    const [token] = [...deps.consumedTokens.keys()];
    await expect(run(deps, { ...args('DELETE'), confirm: true, preview_token: token })).rejects.toThrow(/already used/);
    expect(mock.remove).toHaveBeenCalledTimes(1);
  });
});
