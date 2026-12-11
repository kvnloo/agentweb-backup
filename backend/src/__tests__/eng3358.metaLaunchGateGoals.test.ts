/**
 * ENG-3358 — the Meta launch tracking gate decides per ad set from its optimization goal.
 *
 * The real destination pre-flight runs (pages are served by an injected fetchHtml); Meta Graph
 * reads (ad list, pixels, ad sets, pixel stats) are mocked. No network, no DynamoDB.
 */
const mockListPixels = jest.fn();
const mockListAds = jest.fn();
jest.mock('../services/metaService', () => ({
  __esModule: true,
  metaService: {
    listPixels: (...a: any[]) => mockListPixels(...a),
    listAdsForUtmAudit: (...a: any[]) => mockListAds(...a),
  },
}));

const mockRecord = jest.fn();
jest.mock('../services/chatbotService', () => ({
  __esModule: true,
  chatbotDb: { recordMetaMeasurementCheck: (...a: any[]) => mockRecord(...a) },
}));

const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockAxiosGet(...a) } }));

import {
  _runMetaTrackingGateForTest as gate,
  computeToolkitTrackingWaiverDigest,
  isMetaOptimizationGoalChange,
  META_GOALS_WITHOUT_PIXEL,
  type MetaGateAdSet,
  type MetaGateDeps,
  type MetaGateScope,
} from '../services/metaLaunchGate';

const ACCOUNT = '409853340719899';
const CAMPAIGN = '120200000000000';
const PIXEL = '1012387921717047';
const creds = { accountId: ACCOUNT, accessToken: 'tok' };

const TRACKED = 'https://shop.example/buy';
const UNTRACKED = 'https://www.site.example/lp';
const pages: Record<string, string> = {
  [TRACKED]: `<html><script>fbq('init', '${PIXEL}');</script></html>`,
  [UNTRACKED]: '<html><body>No pixel here</body></html>',
};
const fetchHtml = jest.fn(async (url: string) => {
  if (!(url in pages)) throw new Error(`unexpected fetch ${url}`);
  return pages[url];
});

const adSet = (id: string, over: Partial<MetaGateAdSet> = {}): MetaGateAdSet => ({
  id, name: `Ad set ${id}`, status: 'ACTIVE', campaignStatus: 'ACTIVE', optimizationGoal: 'LINK_CLICKS', ...over,
});

function ads(rows: Array<[adId: string, adSetId: string, url: string]>) {
  mockListAds.mockResolvedValue({
    items: rows.map(([adId, adSetId, url]) => ({ adId, adSetId, campaignId: CAMPAIGN, destinationUrls: [url] })),
    truncated: false,
    pagesFetched: 1,
  });
}

const campaignScope: MetaGateScope = { entityType: 'CAMPAIGN', action: 'UPDATE', params: { status: 'ACTIVE' } };

function run(
  scope: MetaGateScope | undefined,
  deps: Partial<MetaGateDeps>,
  opts: { override?: boolean; adId?: string; pending?: string[] } = {},
) {
  return gate(
    creds, CAMPAIGN, `${scope?.entityType ?? 'CAMPAIGN'}_${scope?.action ?? 'UPDATE'}`, opts.override ?? false, 'sess',
    { fetchHtml, pixelEventHosts: async () => [], ...deps }, opts.adId, opts.pending ?? [], [], scope,
  );
}

const noPixelNote = (url: string) => `No Meta pixel found on ${url}, so only clicks and impressions will be measured.`;

beforeEach(() => {
  jest.clearAllMocks();
  mockListPixels.mockResolvedValue({ pixels: [{ id: PIXEL }], truncated: false, pagesFetched: 1 });
});

describe('allowlisted goals skip the pixel block (req 2)', () => {
  it.each([...META_GOALS_WITHOUT_PIXEL])('%s on a page without a pixel launches, with the exact note', async (goal) => {
    ads([['a1', 's1', UNTRACKED]]);
    const readAdSets = jest.fn(async () => [adSet('s1', { optimizationGoal: goal })]);

    const out = await run(campaignScope, { readAdSets });

    expect(out.proceed).toBe(true);
    expect(out.notes).toEqual([noPixelNote(UNTRACKED)]);
    expect(readAdSets).toHaveBeenCalledWith({ campaignId: CAMPAIGN }, creds, expect.any(Number));
  });

  it('is exactly the fifteen goals in the spec', () => {
    expect([...META_GOALS_WITHOUT_PIXEL].sort()).toEqual([
      'AD_RECALL_LIFT', 'CONVERSATIONS', 'EVENT_RESPONSES', 'IMPRESSIONS', 'LEAD_GENERATION', 'LINK_CLICKS',
      'PAGE_LIKES', 'POST_ENGAGEMENT', 'QUALITY_CALL', 'QUALITY_LEAD', 'REACH', 'REMINDERS_SET', 'THRUPLAY',
      'TWO_SECOND_CONTINUOUS_VIDEO_VIEWS', 'VISIT_INSTAGRAM_PROFILE',
    ]);
  });

  it('adds no note when the page has the pixel', async () => {
    ads([['a1', 's1', TRACKED]]);
    const out = await run(campaignScope, { readAdSets: async () => [adSet('s1')] });
    expect(out).toEqual({ proceed: true, notes: [] });
  });
});

describe('every other goal stays gated (req 2)', () => {
  it.each(['LANDING_PAGE_VIEWS', 'OFFSITE_CONVERSIONS', 'VALUE', 'SOME_FUTURE_GOAL', undefined])(
    '%s on a page without a pixel blocks', async (goal) => {
      ads([['a1', 's1', UNTRACKED]]);
      const out = await run(campaignScope, { readAdSets: async () => [adSet('s1', { optimizationGoal: goal })] });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.reason).toBe('tracking_preflight');
      expect(mockRecord).toHaveBeenCalledWith('sess', expect.objectContaining({ outcome: 'blocked' }));
    },
  );
});

describe('campaign activation checks every ACTIVE ad set (req 1, 8)', () => {
  it('passes a mixed campaign whose conversions ad set lands on a tracked page', async () => {
    ads([['a1', 'clicks', UNTRACKED], ['a2', 'conv', TRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('clicks'), adSet('conv', { name: 'Conversions US', optimizationGoal: 'OFFSITE_CONVERSIONS' })],
    });
    expect(out.proceed).toBe(true);
    expect(out.notes).toEqual([noPixelNote(UNTRACKED)]);
  });

  it('blocks a mixed campaign and names the conversions ad set, not the clicks one', async () => {
    ads([['a1', 'clicks', TRACKED], ['a2', 'conv', UNTRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [
        adSet('clicks', { name: 'Traffic UK' }),
        adSet('conv', { name: 'Conversions US', optimizationGoal: 'OFFSITE_CONVERSIONS' }),
      ],
    });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.error).toContain('ad set "Conversions US" (optimizing for OFFSITE_CONVERSIONS)');
    expect(out.blockResult.error).not.toContain('Traffic UK');
    expect(out.blockResult.error).toContain(UNTRACKED);
  });

  it('ignores ad sets that are not ACTIVE', async () => {
    ads([['a1', 'live', TRACKED], ['a2', 'paused', UNTRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('live'), adSet('paused', { status: 'PAUSED', optimizationGoal: 'OFFSITE_CONVERSIONS' })],
    });
    expect(out.proceed).toBe(true);
    expect(fetchHtml).not.toHaveBeenCalledWith(UNTRACKED, expect.anything());
  });

  it('treats an ad whose ad set is unknown as gated', async () => {
    mockListAds.mockResolvedValue({
      items: [{ adId: 'a1', campaignId: CAMPAIGN, destinationUrls: [UNTRACKED] }], truncated: false, pagesFetched: 1,
    });
    const out = await run(campaignScope, { readAdSets: async () => [adSet('s1')] });
    expect(out.proceed).toBe(false);
  });
});

describe('ad set and ad activation scope (req 1)', () => {
  it('ad set activation reads that ad set and ignores its siblings', async () => {
    ads([['a1', 's1', TRACKED], ['a2', 'sibling', UNTRACKED]]);
    const readAdSets = jest.fn(async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS' })]);
    const out = await run({ entityType: 'AD_SET', action: 'UPDATE', adSetId: 's1', params: { status: 'ACTIVE' } }, { readAdSets });
    expect(readAdSets).toHaveBeenCalledWith({ adSetId: 's1' }, creds, expect.any(Number));
    expect(out.proceed).toBe(true);
  });

  it('ad activation reads the ad\'s ad set from Meta', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const readAdSets = jest.fn(async () => [adSet('s1', { optimizationGoal: 'REACH' })]);
    const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } }, { readAdSets }, { adId: 'a1' });
    expect(readAdSets).toHaveBeenCalledWith({ adId: 'a1' }, creds, expect.any(Number));
    expect(out).toEqual({ proceed: true, notes: [noPixelNote(UNTRACKED)] });
  });

  it('COPY_AD live reads the target ad set named on the copy', async () => {
    ads([['src', 'other', UNTRACKED]]);
    const readAdSets = jest.fn(async () => [adSet('target', { optimizationGoal: 'OFFSITE_CONVERSIONS' })]);
    const out = await run(
      { entityType: 'AD', action: 'COPY_AD', adId: 'src', params: { status: 'ACTIVE', adset_id: 'target' } }, { readAdSets }, { adId: 'src' },
    );
    expect(readAdSets).toHaveBeenCalledWith({ adSetId: 'target' }, creds, expect.any(Number));
    expect(out.proceed).toBe(false);
  });

  it('never takes the goal from caller params', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(
      { entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE', optimization_goal: 'LINK_CLICKS' } },
      { readAdSets: async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS' })] },
      { adId: 'a1' },
    );
    expect(out.proceed).toBe(false);
  });
});

describe('app ad sets skip the web pixel check only for non-web destinations (req 3)', () => {
  const APP_STORE = 'https://apps.apple.com/us/app/example/id123';
  const appOver = {
    'destination_type APP': { destinationType: 'APP' },
    'promoted_object.application_id': { promotedObject: { application_id: '123', object_store_url: APP_STORE } },
  };

  it.each(Object.entries(appOver))('%s with an app store link proceeds without fetching it', async (_label, over) => {
    ads([['a1', 's1', APP_STORE]]);
    const out = await run(campaignScope, { readAdSets: async () => [adSet('s1', { optimizationGoal: 'APP_INSTALLS', ...over })] });
    expect(out).toEqual({ proceed: true, notes: [] });
    expect(fetchHtml).not.toHaveBeenCalled();
  });

  it('proceeds for a deep link and a Google Play link', async () => {
    ads([['a1', 's1', 'myapp://open/promo'], ['a2', 's1', 'https://play.google.com/store/apps/details?id=x']]);
    const out = await run(campaignScope, { readAdSets: async () => [adSet('s1', { optimizationGoal: 'APP_INSTALLS', ...appOver['destination_type APP'] })] });
    expect(out).toEqual({ proceed: true, notes: [] });
    expect(fetchHtml).not.toHaveBeenCalled();
  });

  it.each(Object.entries(appOver))(
    '%s: OFFSITE_CONVERSIONS ad linking to a web page with no pixel blocks (Opslane P1)', async (_label, over) => {
      ads([['a1', 's1', UNTRACKED]]);
      const out = await run(campaignScope, {
        readAdSets: async () => [adSet('s1', { name: 'App conv', optimizationGoal: 'OFFSITE_CONVERSIONS', ...over })],
      });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.reason).toBe('tracking_preflight');
      expect(out.blockResult.error).toContain('ad set "App conv" (optimizing for OFFSITE_CONVERSIONS)');
      expect(out.blockResult.error).not.toContain('Other ad sets in this launch');
      expect(fetchHtml).toHaveBeenCalledWith(UNTRACKED, expect.anything());
      expect(mockRecord).toHaveBeenCalledWith('sess', expect.objectContaining({ outcome: 'blocked' }));
    },
  );

  it('checks the web page and lets the app store link through in the same app ad set', async () => {
    ads([['a1', 's1', APP_STORE], ['a2', 's1', UNTRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('s1', { optimizationGoal: 'APP_INSTALLS', ...appOver['destination_type APP'] })],
    });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.trackingCheck.urlResults.map((r: any) => r.url)).toEqual([UNTRACKED]);
  });

  it('passes an app ad set whose web page has the pixel', async () => {
    ads([['a1', 's1', TRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS', ...appOver['destination_type APP'] })],
    });
    expect(out).toEqual({ proceed: true, notes: [] });
  });

  it('judges an app ad set\'s web page by its goal: LINK_CLICKS gets the note, not a block', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('s1', { optimizationGoal: 'LINK_CLICKS', ...appOver['destination_type APP'] })],
    });
    expect(out).toEqual({ proceed: true, notes: [noPixelNote(UNTRACKED)] });
  });

  it('reads the ad list for an all-app launch, and a failed read blocks', async () => {
    mockListAds.mockRejectedValue(new Error('Graph 500'));
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('s1', { optimizationGoal: 'APP_INSTALLS', ...appOver['destination_type APP'] })],
    });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.error).toContain('could not verify Meta tracking');
  });

  it('a truncated ad list blocks an all-app campaign activation', async () => {
    mockListAds.mockResolvedValue({
      items: [{ adId: 'a1', adSetId: 's1', campaignId: CAMPAIGN, destinationUrls: [APP_STORE] }], truncated: true, pagesFetched: 10,
    });
    const out = await run(campaignScope, {
      readAdSets: async () => [adSet('s1', { optimizationGoal: 'APP_INSTALLS', ...appOver['destination_type APP'] })],
    });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.error).toContain('could not be read completely');
  });
});

describe('pixel stats can stand in for a page check the HTML cannot see (req 4)', () => {
  const conv = (over: Partial<MetaGateAdSet> = {}) => async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS', ...over })];

  it('allows when the ad set\'s promoted pixel recorded events from the domain', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const pixelEventHosts = jest.fn(async () => [{ host: 'www.site.example', count: 42 }]);
    const out = await run(campaignScope, { readAdSets: conv({ promotedObject: { pixel_id: '777' } }), pixelEventHosts });
    expect(out).toEqual({
      proceed: true,
      notes: ['Pixel 777 received events from site.example in the last 7 days, so it is installed in a way the page check cannot see.'],
    });
    expect(pixelEventHosts).toHaveBeenCalledWith('777', 'tok', expect.any(Number), expect.any(Function));
    expect(pixelEventHosts).not.toHaveBeenCalledWith(PIXEL, expect.anything(), expect.anything(), expect.anything());
  });

  it('falls back to the account pixels when the ad set promotes none', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const pixelEventHosts = jest.fn(async () => [{ host: 'site.example', count: 3 }]);
    const out = await run(campaignScope, { readAdSets: conv(), pixelEventHosts });
    expect(out.proceed).toBe(true);
    expect(pixelEventHosts).toHaveBeenCalledWith(PIXEL, 'tok', expect.any(Number), expect.any(Function));
  });

  it.each([
    ['events only from another domain', async () => [{ host: 'elsewhere.example', count: 9 }]],
    ['no events', async () => []],
    ['unreadable stats', async () => { throw new Error('(#100) no permission'); }],
  ])('blocks on %s', async (_label, pixelEventHosts) => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(campaignScope, { readAdSets: conv(), pixelEventHosts: pixelEventHosts as any });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.error).toContain('ad set "Ad set s1" (optimizing for OFFSITE_CONVERSIONS)');
  });
});

describe('optimization goal change on an existing ad set (req 5)', () => {
  const change = (goal: string): MetaGateScope => ({ entityType: 'AD_SET', action: 'UPDATE', adSetId: 's1', params: { optimization_goal: goal } });

  it('checks a delivering ad set against the NEW goal', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(change('OFFSITE_CONVERSIONS'), { readAdSets: async () => [adSet('s1', { optimizationGoal: 'LINK_CLICKS' })] });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.error).toContain('optimizing for OFFSITE_CONVERSIONS');
  });

  it('lets a delivering ad set move to an allowlisted goal', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(change('REACH'), { readAdSets: async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS' })] });
    expect(out).toEqual({ proceed: true, notes: [noPixelNote(UNTRACKED)] });
  });

  it.each([
    ['a paused ad set', { status: 'PAUSED' }],
    ['an ad set in a paused campaign', { campaignStatus: 'PAUSED' }],
  ])('runs no check on %s', async (_label, over) => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(change('OFFSITE_CONVERSIONS'), { readAdSets: async () => [adSet('s1', over)] });
    expect(out).toEqual({ proceed: true });
    expect(fetchHtml).not.toHaveBeenCalled();
    expect(mockListAds).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('isMetaOptimizationGoalChange recognises only an AD_SET UPDATE carrying a goal', () => {
    expect(isMetaOptimizationGoalChange('AD_SET', 'UPDATE', { optimization_goal: 'REACH' })).toBe(true);
    expect(isMetaOptimizationGoalChange('AD_SET', 'UPDATE', { name: 'x' })).toBe(false);
    expect(isMetaOptimizationGoalChange('AD_SET', 'CREATE', { optimization_goal: 'REACH' })).toBe(false);
    expect(isMetaOptimizationGoalChange('CAMPAIGN', 'UPDATE', { optimization_goal: 'REACH' })).toBe(false);
  });
});

describe('fail closed when the ad sets cannot be read (req 7)', () => {
  it('runs the full pixel check, so an allowlisted goal no longer exempts the page', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(campaignScope, { readAdSets: async () => { throw new Error('Graph down'); } });
    expect(out.proceed).toBe(false);
    expect(out.blockResult.reason).toBe('tracking_preflight');
  });

  it('a goal change whose ad set cannot be read is checked, not skipped', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(
      { entityType: 'AD_SET', action: 'UPDATE', adSetId: 's1', params: { optimization_goal: 'REACH' } },
      { readAdSets: async () => { throw new Error('timeout'); } },
    );
    expect(out.proceed).toBe(false);
  });

  it('no scope at all behaves exactly as before (full pixel check)', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const readAdSets = jest.fn();
    const out = await run(undefined, { readAdSets });
    expect(readAdSets).not.toHaveBeenCalled();
    expect(out.proceed).toBe(false);
  });
});

describe('overrides and preview-time checks', () => {
  it('an approved Emma override still proceeds on a gated goal, recorded as overridden', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run(campaignScope, { readAdSets: async () => [adSet('s1', { optimizationGoal: 'OFFSITE_CONVERSIONS' })] }, { override: true });
    expect(out.proceed).toBe(true);
    expect(mockRecord).toHaveBeenCalledWith('sess', expect.objectContaining({ outcome: 'overridden' }));
  });

  it('a dry run decides without writing a ledger row', async () => {
    ads([['a1', 's1', UNTRACKED]]);
    const out = await run({ ...campaignScope, dryRun: true }, { readAdSets: async () => [adSet('s1', { optimizationGoal: 'VALUE' })] });
    expect(out.proceed).toBe(false);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('the toolkit waiver digest is bound to every argument of the write', () => {
    const call = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: ACCOUNT, campaign_id: CAMPAIGN, params: { status: 'ACTIVE' } };
    const digest = computeToolkitTrackingWaiverDigest('secret', call);
    expect(computeToolkitTrackingWaiverDigest('secret', { ...call })).toBe(digest);
    expect(computeToolkitTrackingWaiverDigest('secret', { ...call, campaign_id: '999' })).not.toBe(digest);
    expect(computeToolkitTrackingWaiverDigest('other', call)).not.toBe(digest);
  });
});

describe('default ad set reader (mocked Graph)', () => {
  const graph = (routes: Record<string, any>) => mockAxiosGet.mockImplementation(async (url: string, cfg: any) => {
    const path = url.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '');
    const key = cfg?.params?.after ? `${path}?after=${cfg.params.after}` : path;
    if (!(key in routes)) throw new Error(`unexpected Graph call ${key}`);
    return { data: routes[key] };
  });
  const row = (id: string, over: any = {}) => ({
    id, name: id, status: 'ACTIVE', optimization_goal: 'link_clicks', account_id: ACCOUNT, campaign: { status: 'ACTIVE' }, ...over,
  });

  it('pages through a campaign\'s ad sets and decides from what Meta reports', async () => {
    graph({
      [`${CAMPAIGN}/adsets`]: { data: [row('s1')], paging: { next: 'n', cursors: { after: 'c1' } } },
      [`${CAMPAIGN}/adsets?after=c1`]: { data: [row('s2', { optimization_goal: 'OFFSITE_CONVERSIONS' })] },
    });
    ads([['a1', 's1', UNTRACKED], ['a2', 's2', TRACKED]]);
    const out = await gate(creds, CAMPAIGN, 'CAMPAIGN_UPDATE', false, 'sess', { fetchHtml }, undefined, [], [], campaignScope);
    expect(out).toEqual({ proceed: true, notes: [noPixelNote(UNTRACKED)] });
    expect(mockAxiosGet.mock.calls[0][1].params.fields).toContain('optimization_goal');
    expect(mockAxiosGet.mock.calls[0][1].params.fields).toContain('promoted_object');
  });

  it('resolves an ad to its ad set', async () => {
    graph({ a1: { adset_id: 's1' }, s1: row('s1', { optimization_goal: 'REACH' }) });
    ads([['a1', 's1', UNTRACKED]]);
    const out = await gate(creds, CAMPAIGN, 'AD_UPDATE', false, 'sess', { fetchHtml }, 'a1', [], [],
      { entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } });
    expect(out.proceed).toBe(true);
  });

  it('refuses an ad set from another ad account (falls back to the full check)', async () => {
    graph({ s1: row('s1', { account_id: '111', optimization_goal: 'REACH' }) });
    ads([['a1', 's1', UNTRACKED]]);
    const out = await gate(creds, CAMPAIGN, 'AD_SET_UPDATE', false, 'sess', { fetchHtml }, undefined, [], [],
      { entityType: 'AD_SET', action: 'UPDATE', adSetId: 's1', params: { status: 'ACTIVE' } });
    expect(out.proceed).toBe(false);
  });
});

describe('review fixes', () => {
  const FOREIGN = 'https://foreign.example/lp';
  const BROKEN = 'https://broken.example/lp';
  const conv = (id: string, over: Partial<MetaGateAdSet> = {}) => adSet(id, { optimizationGoal: 'OFFSITE_CONVERSIONS', ...over });
  let clock = 0;
  const realNow = Date.now;

  beforeAll(() => { pages[FOREIGN] = `<html><script>fbq('init', '999999999999');</script></html>`; });
  beforeEach(() => {
    clock = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + clock);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('1. campaign activation treats a missing ad set status as in scope', () => {
    it('gates the ads of an ad set whose status Meta did not report', async () => {
      ads([['a1', 'live', TRACKED], ['a2', 'nostatus', UNTRACKED]]);
      const out = await run(campaignScope, {
        readAdSets: async () => [adSet('live'), conv('nostatus', { name: 'No status', status: undefined })],
      });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.error).toContain('ad set "No status" (optimizing for OFFSITE_CONVERSIONS)');
      expect(fetchHtml).toHaveBeenCalledWith(UNTRACKED, expect.anything());
    });

    it('still skips an ad set Meta reports as off', async () => {
      ads([['a1', 'live', TRACKED], ['a2', 'off', UNTRACKED]]);
      const out = await run(campaignScope, { readAdSets: async () => [adSet('live'), conv('off', { status: 'ARCHIVED' })] });
      expect(out).toEqual({ proceed: true, notes: [] });
    });
  });

  describe('2. pixel evidence is per ad set', () => {
    const hosts = (seenBy: string[]) => jest.fn(async (pixelId: string) =>
      (seenBy.includes(pixelId) ? [{ host: 'site.example', count: 5 }] : []));

    it('names only the ad set whose own pixel never saw the domain', async () => {
      ads([['a1', 's1', UNTRACKED], ['a2', 's2', UNTRACKED]]);
      const pixelEventHosts = hosts(['777']);
      const out = await run(campaignScope, {
        readAdSets: async () => [
          conv('s1', { name: 'Seen', promotedObject: { pixel_id: '777' } }),
          conv('s2', { name: 'Unseen', promotedObject: { pixel_id: '888' } }),
        ],
        pixelEventHosts,
      });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.error).toContain('ad set "Unseen"');
      expect(out.blockResult.error).not.toContain('ad set "Seen"');
      expect(pixelEventHosts).toHaveBeenCalledWith('777', 'tok', expect.any(Number), expect.any(Function));
      expect(pixelEventHosts).toHaveBeenCalledWith('888', 'tok', expect.any(Number), expect.any(Function));
    });

    it('checks an ad set that promotes no pixel against the account pixels only', async () => {
      ads([['a1', 's1', UNTRACKED], ['a2', 's2', UNTRACKED]]);
      const pixelEventHosts = hosts(['777']);
      const out = await run(campaignScope, {
        readAdSets: async () => [conv('s1', { promotedObject: { pixel_id: '777' } }), conv('s2', { name: 'Account pixel' })],
        pixelEventHosts,
      });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.error).toContain('ad set "Account pixel"');
      expect(pixelEventHosts).toHaveBeenCalledWith(PIXEL, 'tok', expect.any(Number), expect.any(Function));
    });

    it('passes when every gated ad set has its own evidence', async () => {
      ads([['a1', 's1', UNTRACKED], ['a2', 's2', UNTRACKED]]);
      const out = await run(campaignScope, {
        readAdSets: async () => [conv('s1', { promotedObject: { pixel_id: '777' } }), conv('s2', { promotedObject: { pixel_id: '888' } })],
        pixelEventHosts: hosts(['777', '888']),
      });
      expect(out.proceed).toBe(true);
      expect(out.notes).toHaveLength(2);
    });
  });

  describe('3. the default pixel stats read follows paging', () => {
    const stats = (pagesByCursor: Record<string, any>, onCall?: () => void) =>
      mockAxiosGet.mockImplementation(async (url: string, cfg: any) => {
        if (!url.endsWith(`/${PIXEL}/stats`)) throw new Error(`unexpected Graph call ${url}`);
        onCall?.();
        const page = pagesByCursor[cfg?.params?.after ?? ''];
        if (!page) throw new Error(`unexpected cursor ${cfg?.params?.after}`);
        return { data: page };
      });
    const page = (hostList: string[], after?: string) => ({
      data: [{ data: hostList.map(value => ({ value, count: 2 })) }],
      ...(after ? { paging: { next: 'n', cursors: { after } } } : {}),
    });
    const readConv = async () => [conv('s1')];

    it('finds the domain on a later page', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      stats({ '': page(['other.example'], 'c1'), c1: page(['site.example']) });
      const out = await run(campaignScope, { readAdSets: readConv, pixelEventHosts: undefined });
      expect(out.proceed).toBe(true);
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
      expect(mockAxiosGet.mock.calls[0][1].params.aggregation).toBe('host');
    });

    it('stops at the first page with a match', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      stats({ '': page(['site.example'], 'c1'), c1: page(['x.example']) });
      const out = await run(campaignScope, { readAdSets: readConv, pixelEventHosts: undefined });
      expect(out.proceed).toBe(true);
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it('stops paging when the lift deadline passes, and blocks', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      stats({ '': page(['other.example'], 'c1'), c1: page(['site.example']) }, () => { clock += 61_000; });
      const out = await run(campaignScope, {
        readAdSets: readConv, pixelEventHosts: undefined, pixelHasRecentActivity: async () => false,
      });
      expect(out.proceed).toBe(false);
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. ad set reads share the launch deadline', () => {
    it('passes the launch deadline to the ad set reader', async () => {
      ads([['a1', 's1', TRACKED]]);
      const start = Date.now();
      const readAdSets = jest.fn(async () => [adSet('s1')]);
      await run(campaignScope, { readAdSets });
      const deadline = (readAdSets.mock.calls[0] as any[])[2];
      expect(deadline).toBeGreaterThan(start);
      expect(deadline).toBeLessThanOrEqual(start + 240_000 + 1_000);
    });

    it('falls back to the full pixel check when the budget runs out mid-read', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      mockAxiosGet.mockImplementation(async (url: string, cfg: any) => {
        if (!url.endsWith(`${CAMPAIGN}/adsets`) || cfg?.params?.after) throw new Error(`unexpected Graph call ${url}`);
        expect(cfg.timeout).toBeLessThanOrEqual(30_000);
        clock += 241_000;
        return {
          data: {
            data: [{ id: 's1', status: 'ACTIVE', optimization_goal: 'LINK_CLICKS', account_id: ACCOUNT }],
            paging: { next: 'n', cursors: { after: 'c1' } },
          },
        };
      });
      const out = await gate(creds, CAMPAIGN, 'CAMPAIGN_UPDATE', false, 'sess',
        { fetchHtml, pixelHasRecentActivity: async () => false }, undefined, [], [], campaignScope);
      expect(out.proceed).toBe(false);           // LINK_CLICKS would have exempted it
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. verified app ad sets skip the web-destination requirement', () => {
    const app = (id: string) => adSet(id, {
      optimizationGoal: 'APP_INSTALLS', promotedObject: { application_id: '1', object_store_url: 'https://apps.apple.com/app/id1' },
    });
    const noUrlAd = () => mockListAds.mockResolvedValue({
      items: [{ adId: 'a1', adSetId: 's1', campaignId: CAMPAIGN, destinationUrls: [] }], truncated: false, pagesFetched: 1,
    });

    it('activates an app ad that has no web URL at all', async () => {
      noUrlAd();
      const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } },
        { readAdSets: async () => [app('s1')] }, { adId: 'a1' });
      expect(out).toEqual({ proceed: true, notes: [] });
    });

    it('creates an app ad whose creative has no web destination', async () => {
      ads([]);
      const resolveCreativeDestinations = jest.fn(async () => []);
      const out = await gate(creds, CAMPAIGN, 'AD_CREATE', false, 'sess',
        { fetchHtml, resolveCreativeDestinations, readAdSets: async () => [app('s1')] }, undefined, [], ['cr1'],
        { entityType: 'AD', action: 'CREATE', adSetId: 's1', params: { status: 'ACTIVE', adset_id: 's1' } });
      expect(out.proceed).toBe(true);
      expect(resolveCreativeDestinations).toHaveBeenCalledWith('cr1', 'tok');
    });

    it('activates an app ad whose only destination is an app store URL', async () => {
      mockListAds.mockResolvedValue({
        items: [{ adId: 'a1', adSetId: 's1', campaignId: CAMPAIGN, destinationUrls: ['https://apps.apple.com/app/id1'] }],
        truncated: false, pagesFetched: 1,
      });
      const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } },
        { readAdSets: async () => [app('s1')] }, { adId: 'a1' });
      expect(out).toEqual({ proceed: true, notes: [] });
      expect(fetchHtml).not.toHaveBeenCalled();
    });

    it('blocks an app ad linking to a web page with no pixel', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } },
        { readAdSets: async () => [app('s1')] }, { adId: 'a1' });
      expect(out.proceed).toBe(false);
    });

    it('blocks an app ad create whose creative links to a web page with no pixel', async () => {
      ads([]);
      const out = await gate(creds, CAMPAIGN, 'AD_CREATE', false, 'sess',
        { fetchHtml, resolveCreativeDestinations: async () => [UNTRACKED], readAdSets: async () => [app('s1')] },
        undefined, [], ['cr1'], { entityType: 'AD', action: 'CREATE', adSetId: 's1', params: { status: 'ACTIVE', adset_id: 's1' } });
      expect(out.proceed).toBe(false);
    });

    it('still blocks an app ad create whose creative cannot be read', async () => {
      ads([]);
      const out = await gate(creds, CAMPAIGN, 'AD_CREATE', false, 'sess',
        { fetchHtml, resolveCreativeDestinations: async () => { throw new Error('Graph 400'); }, readAdSets: async () => [app('s1')] },
        undefined, [], ['cr1'], { entityType: 'AD', action: 'CREATE', adSetId: 's1', params: { status: 'ACTIVE', adset_id: 's1' } });
      expect(out.proceed).toBe(false);
      expect(out.blockResult.error).toContain('could not verify where the requested ad creative sends people');
    });

    it('still blocks an app ad that is not in the ad list', async () => {
      ads([]);
      const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } },
        { readAdSets: async () => [app('s1')] }, { adId: 'a1' });
      expect(out.proceed).toBe(false);
    });

    it('still blocks a web ad set ad with no readable destination', async () => {
      noUrlAd();
      const out = await run({ entityType: 'AD', action: 'UPDATE', adId: 'a1', params: { status: 'ACTIVE' } },
        { readAdSets: async () => [adSet('s1')] }, { adId: 'a1' });
      expect(out.proceed).toBe(false);
    });
  });

  describe('6. a campaign whose ad sets are all off starts nothing', () => {
    it('proceeds without checking any page when every ad set is known off', async () => {
      mockListAds.mockResolvedValue({
        items: [{ adId: 'a1', adSetId: 's1', campaignId: CAMPAIGN, destinationUrls: [UNTRACKED] }], truncated: true, pagesFetched: 10,
      });
      const out = await run(campaignScope, {
        readAdSets: async () => [conv('s1', { status: 'PAUSED' }), conv('s2', { status: 'CAMPAIGN_PAUSED' })],
      });
      expect(out).toEqual({ proceed: true, notes: [] });
      expect(fetchHtml).not.toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalledWith('sess', expect.objectContaining({ outcome: 'passed' }));
    });

    it('keeps the full check when the ad set read failed', async () => {
      ads([['a1', 's1', UNTRACKED]]);
      const out = await run(campaignScope, { readAdSets: async () => { throw new Error('page 3 failed'); } });
      expect(out.proceed).toBe(false);
    });
  });

  describe('7. clicks-goal notes say what actually happened', () => {
    it('says the page could not be checked when the fetch failed', async () => {
      ads([['a1', 's1', BROKEN]]);
      const out = await run(campaignScope, { readAdSets: async () => [adSet('s1')] });
      expect(out).toEqual({
        proceed: true,
        notes: [`Could not check ${BROKEN} for a Meta pixel, so only clicks and impressions are sure to be measured.`],
      });
    });

    it('says the pixel is not this account\'s for a foreign pixel', async () => {
      ads([['a1', 's1', FOREIGN]]);
      const out = await run(campaignScope, { readAdSets: async () => [adSet('s1')] });
      expect(out).toEqual({
        proceed: true,
        notes: [`The pixel on ${FOREIGN} is not this account's, so only clicks and impressions will be measured.`],
      });
    });
  });
});
