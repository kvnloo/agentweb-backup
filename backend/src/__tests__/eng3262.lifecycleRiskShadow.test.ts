/** ENG-3262: shadow risk classification on Meta lifecycle previews (log only). */
import { executeMetaToolkitLifecycle, lifecycleActionToCampaignChange, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';

jest.mock('../mcp/metaToolkitWrites', () => ({ assertAdsManagementGranted: jest.fn() }));

function deps(extra: Partial<MetaToolkitLifecycleDeps> = {}): MetaToolkitLifecycleDeps {
  return {
    assertReady: jest.fn(async () => undefined),
    listAccounts: jest.fn(async () => []),
    readNode: jest.fn(async (_u, _a, _e, id) => ({ id, name: 'C', status: 'PAUSED' } as any)),
    recentSpend: jest.fn(async () => 0),
    archive: jest.fn(), remove: jest.fn(), copy: jest.fn(),
    secret: () => 's', now: () => 1_000_000, consumedTokens: new Map(),
    ...extra,
  };
}
const args = (action: string) => ({ entity_type: 'CAMPAIGN', action, account_id: '111', campaign_id: '900' });

describe('lifecycleActionToCampaignChange', () => {
  it('maps ARCHIVE/DELETE to irreversible gated kinds and COPY to null', () => {
    expect(lifecycleActionToCampaignChange('u', 'a', 'CAMPAIGN', 'ARCHIVE', '1')).toMatchObject({ kind: 'archive', reversible: false });
    expect(lifecycleActionToCampaignChange('u', 'a', 'CAMPAIGN', 'DELETE', '1')).toMatchObject({ kind: 'delete', reversible: false });
    expect(lifecycleActionToCampaignChange('u', 'a', 'CAMPAIGN', 'COPY', '1')).toBeNull();
  });
});

describe('shadow classification on preview', () => {
  it('emits a high-risk classification and leaves the response unchanged', async () => {
    const shadow = jest.fn();
    const withShadow: any = await executeMetaToolkitLifecycle('u1', args('DELETE'), deps({ shadowClassify: shadow }));
    const without: any = await executeMetaToolkitLifecycle('u1', args('DELETE'), deps({ shadowClassify: () => undefined }));
    expect(shadow).toHaveBeenCalledTimes(1);
    expect(shadow.mock.calls[0][1]).toMatchObject({ risk: 'high', decision: 'reject' });
    expect(withShadow.status).toBe('PREVIEW');
    expect(withShadow).toEqual(without);
  });

  it('a throwing shadow hook never breaks the preview', async () => {
    const res: any = await executeMetaToolkitLifecycle('u1', args('ARCHIVE'), deps({ shadowClassify: () => { throw new Error('boom'); } }));
    expect(res.status).toBe('PREVIEW');
  });

  it('COPY previews are not classified', async () => {
    const shadow = jest.fn();
    await executeMetaToolkitLifecycle('u1', args('COPY'), deps({ shadowClassify: shadow }));
    expect(shadow).not.toHaveBeenCalled();
  });
});
