/**
 * ENG-3142 — guarded X Ads writes: preview sends nothing, confirm applies once with the
 * matching single-use token, creates are always PAUSED, ACTIVATE is its own preview, and only a
 * read-back CONFIRMED is success. X is faked behind the `request` / `listAll` deps.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, validateXAdsWriteShape, xWriteToCampaignChanges, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { XAdsApiError } from '../services/xAdsClient';

const NOW = Date.parse('2026-11-20T00:00:00Z');
const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };

/** A tiny in-memory X Ads account. */
function fakeX() {
  const store: Record<string, Record<string, any>> = {
    funding_instruments: { fi1: { id: 'fi1', entity_status: 'ACTIVE', currency: 'USD', funded_amount_local_micro: 1 } },
    campaigns: {
      // Legacy campaign-budget campaign (pre-v12 CBO).
      c1: { id: 'c1', name: 'Launch', entity_status: 'PAUSED', funding_instrument_id: 'fi1', daily_budget_amount_local_micro: 50000000 },
      // Current shape: budget lives on its line items.
      c2: { id: 'c2', name: 'Spring', entity_status: 'PAUSED', funding_instrument_id: 'fi1', budget_optimization: 'LINE_ITEM' },
    },
    line_items: {
      l1: { id: 'l1', name: 'LI', entity_status: 'PAUSED', campaign_id: 'c1', objective: 'ENGAGEMENTS', bid_strategy: 'AUTO' },
      l2: { id: 'l2', name: 'A', entity_status: 'PAUSED', campaign_id: 'c2', objective: 'ENGAGEMENTS', bid_strategy: 'AUTO', daily_budget_amount_local_micro: 20000000 },
      l3: { id: 'l3', name: 'B', entity_status: 'ACTIVE', campaign_id: 'c2', objective: 'ENGAGEMENTS', bid_strategy: 'AUTO', daily_budget_amount_local_micro: 15000000 },
    },
  };
  const promoted: any[] = [];
  const criteria: any[] = [];
  const writes: Array<{ method: string; path: string; query?: any; json?: any }> = [];
  let seq = 0;
  const request = jest.fn(async ({ method = 'GET', path, query, json }: any) => {
    const m = path.match(/^\/accounts\/acc1\/(funding_instruments|campaigns|line_items)(?:\/(\w+))?$/);
    if (method === 'GET' && m?.[2]) {
      const row = store[m[1]][m[2]];
      if (!row) throw new XAdsApiError('X Ads API 404: NOT_FOUND', 404);
      return { data: { ...row } };
    }
    writes.push({ method, path, query, json });
    if (method === 'POST' && m && !m[2]) {
      const id = `new${++seq}`;
      store[m[1]][id] = { id, ...query, ...(query.placements ? { placements: String(query.placements).split(',') } : {}) };
      return { data: store[m[1]][id] };
    }
    if (method === 'PUT' && m?.[2]) {
      Object.assign(store[m[1]][m[2]], query);
      return { data: store[m[1]][m[2]] };
    }
    if (method === 'POST' && path === '/accounts/acc1/promoted_tweets') {
      for (const t of String(query.tweet_ids).split(',')) promoted.push({ id: `pt${t}`, tweet_id: t, line_item_id: query.line_item_id });
      return { data: promoted };
    }
    if (method === 'POST' && path === '/batch/accounts/acc1/targeting_criteria') {
      for (const op of json) criteria.push({ ...op.params });
      return { data: criteria };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  const listAll = jest.fn(async ({ path, query }: any) => {
    if (path.endsWith('promoted_tweets')) return promoted;
    if (path.endsWith('targeting_criteria')) return criteria;
    if (path.endsWith('funding_instruments')) return Object.values(store.funding_instruments);
    if (path.endsWith('line_items')) return Object.values(store.line_items).filter((li) => !query?.campaign_ids || li.campaign_id === query.campaign_ids);
    return [];
  });
  return { store, writes, request, listAll };
}

function deps(x = fakeX(), over: Partial<XAdsWriteDeps> = {}) {
  const d: XAdsWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    request: x.request as any,
    listAll: x.listAll as any,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    ...over,
  };
  return { d, x };
}

async function previewThenConfirm(args: any, d: XAdsWriteDeps) {
  const preview = await executeXAdsWrite('u1', args, session, 'USD', d);
  expect(preview.status).toBe('PREVIEW');
  return executeXAdsWrite('u1', { ...args, confirm: true, preview_token: (preview as any).preview_token }, session, 'USD', d);
}

describe('ENG-3142 X Ads guarded writes', () => {
  it('CAMPAIGN CREATE: preview sends nothing; confirm creates it PAUSED with budget_optimization=LINE_ITEM and no budget, verified', async () => {
    const { d, x } = deps();
    const args = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Black Friday', funding_instrument_id: 'fi1' };
    const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    expect(preview.status).toBe('PREVIEW');
    expect(preview.preview).toMatch(/per line item/);
    expect(preview.preview).toMatch(/created PAUSED/);
    expect(x.writes).toHaveLength(0);

    const done: any = await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', entity_status: 'PAUSED' });
    expect(x.writes).toHaveLength(1);
    expect(x.writes[0].query).toMatchObject({ entity_status: 'PAUSED', budget_optimization: 'LINE_ITEM', funding_instrument_id: 'fi1' });
    expect(x.writes[0].query).not.toHaveProperty('daily_budget_amount_local_micro');
    expect(x.writes[0].query).not.toHaveProperty('total_budget_amount_local_micro');
  });

  it('CAMPAIGN CREATE with a budget is refused, pointing at line-item budgets', () => {
    for (const extra of [{ daily_budget: 25 }, { total_budget: 500 }]) {
      expect(() => validateXAdsWriteShape({ entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1', ...extra }, 'USD'))
        .toThrow(/LINE_ITEM CREATE/);
    }
  });

  it.each([
    ['CAMPAIGN', { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1' }],
    ['LINE_ITEM', { entity_type: 'LINE_ITEM', action: 'CREATE', name: 'n', campaign_id: 'c2', objective: 'ENGAGEMENTS', daily_budget: 20 }],
  ])('ENG-3901: %s CREATE refuses an end at or before the start, before the preview', async (_what, args) => {
    const { d, x } = deps();
    const start_time = '2027-01-10T09:00:00Z';
    // The last one is an hour before the start, although it reads as later.
    for (const end_time of ['2027-01-09T09:00:00Z', start_time, '2027-01-10T10:00:00+02:00']) {
      await expect(executeXAdsWrite('u1', { ...args, start_time, end_time }, session, 'USD', d)).rejects.toThrow('end_time must be after start_time.');
    }
    expect(x.writes).toHaveLength(0);
    for (const times of [{ start_time, end_time: '2027-01-10T10:00:00Z' }, { start_time }, { end_time: '2027-01-10T10:00:00Z' }]) {
      expect(((await executeXAdsWrite('u1', { ...args, ...times }, session, 'USD', d)) as any).status).toBe('PREVIEW');
    }
  });

  it('ENG-3967: LINE_ITEM CREATE without a start refuses an end that has passed, before the preview and at the confirm', async () => {
    let now = NOW;
    const { d, x } = deps(undefined, { now: () => now });
    const args = { entity_type: 'LINE_ITEM', action: 'CREATE', name: 'n', campaign_id: 'c2', objective: 'ENGAGEMENTS', daily_budget: 20 };
    for (const end_time of ['2026-01-10T09:00:00Z', '2026-11-20T00:00:00Z']) {
      await expect(executeXAdsWrite('u1', { ...args, end_time }, session, 'USD', d)).rejects.toThrow('end_time must be after start_time.');
    }
    const soon = { ...args, end_time: '2026-11-20T00:05:00Z' };
    const { preview_token }: any = await executeXAdsWrite('u1', soon, session, 'USD', d);
    now += 6 * 60_000;
    await expect(executeXAdsWrite('u1', { ...soon, confirm: true, preview_token }, session, 'USD', d)).rejects.toThrow('end_time must be after start_time.');
    expect(x.writes).toHaveLength(0);
    now = NOW;
    expect(await previewThenConfirm(soon, d)).toMatchObject({ verification: 'CONFIRMED' });
  });

  it('CAMPAIGN CREATE without a usable funding instrument tells the user to add a payment method at ads.x.com', async () => {
    const args = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1' };
    for (const fi of [undefined, { id: 'fi1', entity_status: 'CANCELLED', currency: 'USD' }, { id: 'fi1', entity_status: 'ACTIVE', able_to_fund: false, currency: 'USD' }]) {
      const x = fakeX();
      if (fi) x.store.funding_instruments = { fi1: fi }; else x.store.funding_instruments = {};
      const { d } = deps(x);
      await expect(executeXAdsWrite('u1', args, session, 'USD', d)).rejects.toThrow(/payment method at ads\.x\.com \(Billing\)/);
      expect(x.writes).toHaveLength(0);
    }
    // A usable instrument exists but a different id was passed: refused, naming the usable one.
    const x = fakeX();
    const { d } = deps(x);
    await expect(executeXAdsWrite('u1', { ...args, funding_instrument_id: 'fi9' }, session, 'USD', d)).rejects.toThrow(/Usable funding instruments: fi1/);
  });

  it('CAMPAIGN UPDATE budget: allowed on a legacy campaign that has one, refused on a LINE_ITEM-budget campaign', async () => {
    const { d, x } = deps();
    const legacy: any = await previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', daily_budget: 60 }, d);
    expect(legacy).toMatchObject({ success: true, verification: 'CONFIRMED' });
    await expect(executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c2', daily_budget: 60 }, session, 'USD', d))
      .rejects.toThrow(/LINE_ITEM UPDATE/);
    // A rename on the same campaign is still fine.
    await expect(previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c2', name: 'Summer' }, d)).resolves.toMatchObject({ verification: 'CONFIRMED' });
    expect(x.writes).toHaveLength(2);
  });

  it('LINE_ITEM CREATE requires daily_budget and sends it (and total_budget) as micros; UPDATE can change both', async () => {
    expect(() => validateXAdsWriteShape({ entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c2', name: 'n', objective: 'REACH' }, 'USD'))
      .toThrow(/needs daily_budget/);
    const { d, x } = deps();
    const args = { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c2', name: 'n', objective: 'REACH', daily_budget: 12.5, total_budget: 300 };
    const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    expect(preview.preview).toMatch(/Daily budget: 12\.50 USD/);
    expect(preview.preview).toMatch(/Total budget: 300\.00 USD/);
    const done: any = await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(x.writes[0].query).toMatchObject({ daily_budget_amount_local_micro: 12500000, total_budget_amount_local_micro: 300000000 });

    const upd: any = await previewThenConfirm({ entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l2', daily_budget: 30, total_budget: 900 }, d);
    expect(upd).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(x.store.line_items.l2).toMatchObject({ daily_budget_amount_local_micro: 30000000, total_budget_amount_local_micro: 900000000 });
  });

  it('ACTIVATE: a campaign shows the sum of its line items\' daily budgets; a line item shows its own', async () => {
    const { d, x } = deps();
    const camp: any = await executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c2' }, session, 'USD', d);
    expect(camp.preview).toMatch(/up to 35\.00 USD .*\/day/);
    expect(camp.preview).toMatch(/2 line item/);
    const li: any = await executeXAdsWrite('u1', { entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'l2' }, session, 'USD', d);
    expect(li.preview).toMatch(/up to 20\.00 USD .*\/day \(its daily budget\)/);
    expect(x.writes).toHaveLength(0);

    // The ceiling applies to the line-item sum on campaign activation.
    const capped = deps(undefined, { spendCeilingPolicy: () => ({ maxDailyBudget: 30000000 }) }).d;
    await expect(executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c2' }, session, 'USD', capped)).rejects.toThrow(/Activating/);
    await expect(executeXAdsWrite('u1', { entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'l2' }, session, 'USD', capped)).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  describe('ENG-3612: raising a total budget that no daily budget caps', () => {
    const limit = { spendCeilingPolicy: () => ({ maxDailyBudget: 500000000, maxChangeRatio: 2 }) };
    const raise = (total: number, over: object = {}) => ({ entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l3', total_budget: total, ...over });
    /** l3 is ACTIVE; here it has only a total budget of 100. */
    const totalOnly = () => {
      const x = fakeX();
      delete x.store.line_items.l3.daily_budget_amount_local_micro;
      x.store.line_items.l3.total_budget_amount_local_micro = 100000000;
      return x;
    };

    it('is refused above the change limit, in the account currency and naming total_budget', async () => {
      const x = totalOnly();
      await expect(executeXAdsWrite('u1', raise(100000), session, 'USD', deps(x, limit).d))
        .rejects.toThrow(/^total_budget change 100\.00 USD -> 100,?000\.00 USD is 1000\.00x, above/);
      expect(x.writes).toHaveLength(0);
    });

    it('is refused on an older campaign that has only a total budget', async () => {
      const x = fakeX();
      delete x.store.campaigns.c1.daily_budget_amount_local_micro;
      x.store.campaigns.c1.total_budget_amount_local_micro = 100000000;
      await expect(executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', total_budget: 201 }, session, 'USD', deps(x, limit).d))
        .rejects.toThrow(/total_budget change/);
      expect(x.writes).toHaveLength(0);
    });

    it('is refused at confirm when the daily budget went away after the preview', async () => {
      const x = totalOnly();
      x.store.line_items.l3.daily_budget_amount_local_micro = 15000000;
      const { d } = deps(x, limit);
      const preview: any = await executeXAdsWrite('u1', raise(900), session, 'USD', d);
      expect(preview.status).toBe('PREVIEW');
      delete x.store.line_items.l3.daily_budget_amount_local_micro;
      await expect(executeXAdsWrite('u1', { ...raise(900), confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/total_budget change/);
      expect(x.writes).toHaveLength(0);
    });

    it('needs a new preview when the campaign that caps it changed after the preview', async () => {
      const x = totalOnly();
      x.store.campaigns.c2.daily_budget_amount_local_micro = 50000000;
      const { d } = deps(x, limit);
      const preview: any = await executeXAdsWrite('u1', raise(900), session, 'USD', d);
      x.store.campaigns.c2.daily_budget_amount_local_micro = 400000000;
      await expect(executeXAdsWrite('u1', { ...raise(900), confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/does not match/);
      expect(x.writes).toHaveLength(0);
    });

    it.each([
      ['raised within the limit', totalOnly, raise(200)],
      ['lowered', totalOnly, raise(10)],
      ['raised together with a new daily budget', totalOnly, raise(900, { daily_budget: 20 })],
      ['raised when the line item has a daily budget', () => { const x = totalOnly(); x.store.line_items.l3.daily_budget_amount_local_micro = 15000000; return x; }, raise(900)],
      ['raised when its campaign has a daily budget', () => { const x = totalOnly(); x.store.campaigns.c2.daily_budget_amount_local_micro = 50000000; return x; }, raise(900)],
    ])('is allowed when %s', async (_name, make, args) => {
      await expect(previewThenConfirm(args, deps(make(), limit).d)).resolves.toMatchObject({ success: true, verification: 'CONFIRMED' });
    });

    it('is allowed when no limit is set', async () => {
      await expect(previewThenConfirm(raise(100000), deps(totalOnly()).d)).resolves.toMatchObject({ verification: 'CONFIRMED' });
    });
  });

  describe('ENG-3605: ACTIVATE of a campaign whose line items have no daily budget', () => {
    const activate = { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c2' };
    const limit = { spendCeilingPolicy: () => ({ maxDailyBudget: 500000000, maxChangeRatio: 2 }) };
    const totalOnly = (x: ReturnType<typeof fakeX>, id: string) => {
      delete x.store.line_items[id].daily_budget_amount_local_micro;
      x.store.line_items[id].total_budget_amount_local_micro = 90000000000;
    };

    it('is refused when a running line item has only a total budget, like that line item\'s own ACTIVATE', async () => {
      const x = fakeX();
      totalOnly(x, 'l3');
      const { d } = deps(x, limit);
      await expect(executeXAdsWrite('u1', activate, session, 'USD', d)).rejects.toThrow(/could not be evaluated/);
      x.store.line_items.l3.entity_status = 'PAUSED';
      await expect(executeXAdsWrite('u1', { entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'l3' }, session, 'USD', d)).rejects.toThrow(/could not be evaluated/);
      expect(x.writes).toHaveLength(0);
    });

    it('is refused at confirm when the daily budget went away after the preview', async () => {
      const x = fakeX();
      const { d } = deps(x, limit);
      const preview: any = await executeXAdsWrite('u1', activate, session, 'USD', d);
      expect(preview.status).toBe('PREVIEW');
      totalOnly(x, 'l3');
      await expect(executeXAdsWrite('u1', { ...activate, confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/could not be evaluated/);
      expect(x.writes).toHaveLength(0);
    });

    it('is allowed when only a paused line item has no daily budget', async () => {
      const x = fakeX();
      totalOnly(x, 'l2');
      const { d } = deps(x, limit);
      await expect(previewThenConfirm(activate, d)).resolves.toMatchObject({ success: true, verification: 'CONFIRMED' });
    });

    it('is allowed when every running line item has a daily budget, and when there are no line items', async () => {
      const x = fakeX();
      await expect(previewThenConfirm(activate, deps(x, limit).d)).resolves.toMatchObject({ verification: 'CONFIRMED' });
      const empty = fakeX();
      empty.store.line_items = {};
      await expect(previewThenConfirm(activate, deps(empty, limit).d)).resolves.toMatchObject({ verification: 'CONFIRMED' });
    });
  });

  it('a preview token is single use and bound to the exact arguments', async () => {
    const { d, x } = deps();
    const args = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', daily_budget: 60 };
    const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    await expect(executeXAdsWrite('u1', { ...args, daily_budget: 600, confirm: true, preview_token: preview.preview_token }, session, 'USD', d))
      .rejects.toThrow(/does not match/);
    await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
    // The applied change moved the state the token was bound to, so it no longer matches at all.
    await expect(executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d))
      .rejects.toThrow(/does not match/);
    expect(x.writes).toHaveLength(1);

    // A write whose bound state does not move (promote on an unchanged line item) is refused as already used.
    const promote = { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['1850000000000000009'] };
    const p2: any = await executeXAdsWrite('u1', promote, session, 'USD', d);
    await executeXAdsWrite('u1', { ...promote, confirm: true, preview_token: p2.preview_token }, session, 'USD', d);
    await expect(executeXAdsWrite('u1', { ...promote, confirm: true, preview_token: p2.preview_token }, session, 'USD', d))
      .rejects.toThrow(/already used/);
    expect(x.writes).toHaveLength(2);
  });

  it('a create can never carry a status; activation is its own ACTIVATE preview', async () => {
    expect(() => validateXAdsWriteShape({ entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1', entity_status: 'ACTIVE' }, 'USD'))
      .toThrow(/always PAUSED/);
    const { d, x } = deps();
    const preview: any = await executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c1' }, session, 'USD', d);
    expect(preview.preview).toMatch(/PAUSED → ACTIVE/);
    expect(preview.preview).toMatch(/50.00 USD/);
    expect(x.writes).toHaveLength(0);
  });

  describe('ENG-3713: start_time and end_time', () => {
    const CREATES = {
      CAMPAIGN: { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1' },
      LINE_ITEM: { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c2', name: 'n', objective: 'WEBSITE_CLICKS', daily_budget: 10 },
    };

    it.each([
      ['a day that does not exist', '2027-02-30T09:00:00Z'],
      ['29 February in a normal year', '2027-02-29T09:00:00+02:00'],
      ['a date without a time on a day that does not exist', '2027-04-31'],
      ['text that is not ISO 8601', 'March 5 2027'],
      ['a day and month without leading zeros', '2027-3-5'],
    ])('refuses %s in the preview, before reading or sending anything', async (_what, time) => {
      const { d, x } = deps();
      for (const create of Object.values(CREATES)) {
        for (const field of ['start_time', 'end_time']) {
          await expect(executeXAdsWrite('u1', { ...create, [field]: time }, session, 'USD', d)).rejects.toThrow(`${field} must be an ISO 8601 date-time.`);
        }
      }
      expect(x.request).not.toHaveBeenCalled();
    });

    it.each([
      ['2027-03-05T09:00:00Z', '2027-03-05T09:00:00Z'],
      ['2027-02-28T23:30:00-08:00', '2027-03-01T07:30:00Z'],
      ['2028-02-29T09:00:00.000Z', '2028-02-29T09:00:00Z'],
      ['2027-03-05', '2027-03-05T00:00:00Z'],
    ])('sends %s as %s', (time, sent) => {
      for (const create of Object.values(CREATES)) {
        for (const field of ['start_time', 'end_time']) {
          expect(validateXAdsWriteShape({ ...create, [field]: time }, 'USD').fields).toMatchObject({ [field]: sent });
        }
      }
    });
  });

  describe('ENG-3715: the CAMPAIGN CREATE preview shows the schedule that will be sent', () => {
    const create = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'n', funding_instrument_id: 'fi1' };
    const start = '2027-02-01T09:00:00Z';
    const end = '2027-02-28T09:00:00Z';

    it.each([
      ['both times', { start_time: start, end_time: end }, `Schedule: starts ${start}, ends ${end}.`],
      ['only a start', { start_time: start }, `Schedule: starts ${start}.`],
      ['only an end', { end_time: end }, `Schedule: ends ${end}.`],
      ['a time in another time zone, as it is sent', { end_time: '2027-02-27T23:30:00-08:00' }, 'Schedule: ends 2027-02-28T07:30:00Z.'],
    ])('names %s', async (_what, times, line) => {
      const { d } = deps();
      const preview: any = await executeXAdsWrite('u1', { ...create, ...times }, session, 'USD', d);
      expect(preview.preview.split('\n').filter((l: string) => l.startsWith('Schedule:'))).toEqual([line]);
    });

    it('has no schedule line without either time', async () => {
      const { d } = deps();
      const preview: any = await executeXAdsWrite('u1', create, session, 'USD', d);
      expect(preview.preview).not.toMatch(/Schedule/);
    });

    it('sends only the times that were given', async () => {
      const { d, x } = deps();
      await previewThenConfirm({ ...create, end_time: end }, d);
      expect(x.writes[0].query).toMatchObject({ end_time: end });
      expect(x.writes[0].query).not.toHaveProperty('start_time');
    });
  });

  it('LINE_ITEM CREATE: PAUSED, automatic bid by default, targeting applied in one batch and read back', async () => {
    const { d, x } = deps();
    const done: any = await previewThenConfirm({
      entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c2', name: 'US devs', objective: 'WEBSITE_CLICKS', daily_budget: 10,
      targeting: { locations: ['96683cc9126741d1'], keywords: ['typescript'], follower_lookalike_user_ids: ['783214'] },
    }, d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(x.writes[0].query).toMatchObject({ entity_status: 'PAUSED', product_type: 'PROMOTED_TWEETS', bid_strategy: 'AUTO', placements: 'ALL_ON_TWITTER' });
    // X requires start_time on line items; defaulted to "now" at apply time.
    expect(x.writes[0].query.start_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/); // X rejects milliseconds
    // ...and end_time (required by X): 30 days after start by default.
    expect(Date.parse(x.writes[0].query.end_time) - Date.parse(x.writes[0].query.start_time)).toBe(30 * 86400000);
    expect(x.writes[1].json.map((o: any) => o.params.targeting_type)).toEqual(['LOCATION', 'BROAD_KEYWORD', 'SIMILAR_TO_FOLLOWERS_OF_USER']);
    expect(x.writes[1].json.every((o: any) => o.params.operator_type === 'EQ')).toBe(true); // X requires operator_type
  });

  describe('ENG-3783: LINE_ITEM CREATE keywords are trimmed before they are checked', () => {
    const lineItem = { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c2', name: 'Shoes', objective: 'WEBSITE_CLICKS', daily_budget: 10 };

    it.each([[['   ']], [['shoes', ' ']], [['']]])('refuses a blank keyword before any call to X: %j', async (keywords) => {
      const { d, x } = deps();
      await expect(executeXAdsWrite('u1', { ...lineItem, targeting: { keywords } }, session, 'USD', d)).rejects.toThrow(/targeting\.keywords/);
      expect(x.request).not.toHaveBeenCalled();
    });

    it('sends the same keyword with and without spaces around it once', async () => {
      const { d, x } = deps();
      const done: any = await previewThenConfirm({ ...lineItem, targeting: { keywords: ['shoes', ' shoes ', 'running shoes'] } }, d);
      expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
      expect(x.writes[1].json.map((o: any) => o.params.targeting_value)).toEqual(['shoes', 'running shoes']);
    });
  });

  it('PROMOTED_TWEET CREATE promotes existing posts and confirms each one', async () => {
    const { d } = deps();
    const done: any = await previewThenConfirm({ entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['1850000000000000001', '1850000000000000002'] }, d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', promoted_tweet_ids: ['pt1850000000000000001', 'pt1850000000000000002'] });
  });

  it('an object that does not exist is refused before any token is minted', async () => {
    const { d, x } = deps();
    await expect(executeXAdsWrite('u1', { entity_type: 'LINE_ITEM', action: 'PAUSE', line_item_id: 'nope' }, session, 'USD', d)).rejects.toThrow(/not found/);
    expect(x.writes).toHaveLength(0);
  });

  it('spend ceiling (micros) refuses a budget and an activation above it', async () => {
    const { d } = deps(undefined, { spendCeilingPolicy: () => ({ maxDailyBudget: 40000000 }) });
    await expect(executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', daily_budget: 41 }, session, 'USD', d)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(executeXAdsWrite('u1', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c1' }, session, 'USD', d)).rejects.toThrow(/Activating/);
  });

  it('no definite answer from X is UNCONFIRMED (may have applied), a 4xx is a refusal (did not apply)', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    const { d } = deps(x);
    x.request.mockImplementation(async (o: any) => {
      if (o.method === 'PUT') throw new XAdsApiError('X Ads API: no response was received', 0);
      return real(o);
    });
    const r: any = await previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' }, d);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });

    x.request.mockImplementation(async (o: any) => {
      if (o.method === 'PUT') throw new XAdsApiError('X Ads API 400: INVALID', 400);
      return real(o);
    });
    const fresh = deps(x).d; // new token store: same args + state + clock mint the same token
    await expect(previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' }, fresh)).rejects.toThrow(/nothing was changed/);
  });

  it('accepted but unchanged on read-back is MISMATCH, never success', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => (o.method === 'PUT' ? { data: {} } : real(o)));
    const { d } = deps(x);
    const r: any = await previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', name: 'Renamed' }, d);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH', mismatched_fields: ['name'] });
  });

  it('money: extra precision is refused, never rounded', () => {
    expect(() => validateXAdsWriteShape({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', daily_budget: 10.123 }, 'USD')).toThrow(/decimals/);
    expect(() => validateXAdsWriteShape({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'c1', daily_budget: 0 }, 'USD')).toThrow(/greater than 0/);
  });
});

describe('ENG-3265: shadow risk classification on previews (log only)', () => {
  const t = { kind: 'line_item', id: 'l2' };
  it('maps ops to risk-policy kinds; creates are not classified', () => {
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM PAUSE', target: t, fields: { entity_status: 'PAUSED' } }, {})[0]).toMatchObject({ kind: 'pause', provider: 'x_ads' });
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM ACTIVATE', target: t, fields: { entity_status: 'ACTIVE' } }, {})[0]).toMatchObject({ kind: 'activation' });
    expect(xWriteToCampaignChanges('u', 'a', { op: 'CAMPAIGN CREATE', fields: { name: 'x' } }, {})).toEqual([]);
    const prior = { daily_budget_amount_local_micro: 20000000 };
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM UPDATE', target: t, fields: { daily_budget_amount_local_micro: 30000000 } }, prior).map((c) => c.kind)).toEqual(['budget_increase']);
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM UPDATE', target: t, fields: { daily_budget_amount_local_micro: 10000000 } }, prior).map((c) => c.kind)).toEqual(['budget_decrease']);
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM UPDATE', target: t, fields: { total_budget_amount_local_micro: 1 } }, {}).map((c) => c.kind)).toEqual(['budget_increase']);
    expect(xWriteToCampaignChanges('u', 'a', { op: 'LINE_ITEM UPDATE', target: t, fields: { name: 'n', bid_strategy: 'MAX', bid_amount_local_micro: 5 } }, {}).map((c) => c.kind)).toEqual(['bid_adjustment', 'creative_copy_edit']);
  });

  it('emits classification without changing the preview response', async () => {
    const args = { entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'l2' };
    const shadow = jest.fn();
    const withShadow: any = await executeXAdsWrite('u1', args, session, 'USD', deps(undefined, { shadowClassify: shadow }).d);
    const without: any = await executeXAdsWrite('u1', args, session, 'USD', deps(undefined, { shadowClassify: () => undefined }).d);
    expect(shadow).toHaveBeenCalledTimes(1);
    expect(shadow.mock.calls[0][0]).toMatchObject({ kind: 'activation', objectId: 'acc1:line_item:l2' });
    expect(withShadow.status).toBe('PREVIEW');
    expect(withShadow).toEqual(without);
  });

  it('a throwing hook never breaks the preview, and confirm does not re-run it', async () => {
    const shadow = jest.fn(() => { throw new Error('boom'); });
    const { d } = deps(undefined, { shadowClassify: shadow });
    const args = { entity_type: 'LINE_ITEM', action: 'PAUSE', line_item_id: 'l3' };
    const res: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    expect(res.status).toBe('PREVIEW');
    await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: res.preview_token }, session, 'USD', d);
    expect(shadow).toHaveBeenCalledTimes(1);
  });
});
