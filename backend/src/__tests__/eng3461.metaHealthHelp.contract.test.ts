/**
 * ENG-3461 — metaToolkitHealth.ts and metaToolkitHelp.ts boundary contract.
 *
 * eng2916.metaToolkitHealth.test.ts, eng3030.opportunityScoreAdEntities.test.ts and
 * eng2978.metaToolkitHelp.test.ts cover the main paths. This file covers the edges: empty and
 * malformed Meta payloads, the spend-cap warning boundary, argument validation that must happen
 * before any Graph read, and what the help lookup does with input that is not a usable string.
 *
 * Every Graph read is an injected jest mock. Nothing here imports the gateway, the service graph
 * or a network client.
 */
import {
  ACCOUNT_FIELDS,
  ADSET_FIELDS,
  DEFAULT_RECOMMENDATIONS,
  MAX_RECOMMENDATIONS,
  META_HEALTH_TOOL_DEFINITIONS,
  META_HEALTH_TOOL_NAMES,
  OPPORTUNITY_SCORE_FIELDS,
  SPEND_CAP_WARN_RATIO,
  isMetaHealthTool,
  parseOpportunityScoreArgs,
  runMetaHealthTool,
  summarizeAccountHealth,
  summarizeLearningPhase,
  summarizeOpportunityScore,
  type MetaHealthDeps,
} from '../mcp/metaToolkitHealth';
import { HELP_ARTICLE_DEFINITION, META_HELP_ARTICLES, getMetaHelpArticles } from '../mcp/metaToolkitHelp';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value as object).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const depsReturning = (...responses: any[]) => {
  const readAccountGraph = jest.fn();
  responses.forEach((r) => readAccountGraph.mockResolvedValueOnce(r));
  return { deps: { readAccountGraph } as MetaHealthDeps, readAccountGraph };
};

describe('ENG-3461 account health: empty and malformed payloads', () => {
  it.each([undefined, null, {}, 'not an object', 42, []])('a payload of %p is reported as not deliverable, with no spend figures', (raw) => {
    const health = summarizeAccountHealth(raw);
    expect(health).toMatchObject({
      account_id: '',
      currency: '',
      can_deliver: false,
      account_status: 'UNKNOWN_undefined',
      disable_reason: 'NONE',
      spend_cap: null,
      amount_spent: null,
      remaining: null,
    });
    expect(health.warnings).toHaveLength(1);
    expect(health.warnings[0]).toMatch(/ads will not deliver/);
  });

  it('an unrecognised status or disable reason is labelled UNKNOWN_<code>, never passed off as active', () => {
    const health = summarizeAccountHealth({ id: 'act_1', currency: 'USD', account_status: 555, disable_reason: 99 });
    expect(health.can_deliver).toBe(false);
    expect(health.account_status).toBe('UNKNOWN_555');
    expect(health.disable_reason).toBe('UNKNOWN_99');
    expect(health.warnings[0]).toContain('UNKNOWN_555 (reason: UNKNOWN_99)');
  });

  it.each([['abc'], [''], [null], [undefined], ['NaN'], ['Infinity']])('a spend_cap / amount_spent of %p is null, and produces no cap warning', (bad) => {
    const health = summarizeAccountHealth({ id: 'act_1', currency: 'USD', account_status: 1, spend_cap: bad, amount_spent: bad });
    expect(health).toMatchObject({ can_deliver: true, spend_cap: null, amount_spent: null, remaining: null, warnings: [] });
  });

  it('a negative spend_cap counts as no cap', () => {
    const health = summarizeAccountHealth({ currency: 'USD', account_status: 1, spend_cap: '-500', amount_spent: '100' });
    expect(health).toMatchObject({ spend_cap: null, amount_spent: 1, remaining: null, warnings: [] });
  });

  it('a cap with an unreadable amount_spent gives no remaining figure and no cap warning', () => {
    const health = summarizeAccountHealth({ currency: 'USD', account_status: 1, spend_cap: '10000', amount_spent: 'abc' });
    expect(health).toMatchObject({ spend_cap: 100, amount_spent: null, remaining: null, warnings: [] });
  });

  it('warns from exactly the warn ratio, says "reached" at the cap, and never reports a negative remaining', () => {
    const at = (spent: number) => summarizeAccountHealth({ currency: 'USD', account_status: 1, spend_cap: '10000', amount_spent: String(spent) });
    expect(SPEND_CAP_WARN_RATIO).toBe(0.9);
    expect(at(8999).warnings).toEqual([]);
    expect(at(9000).warnings).toEqual(['Account spending limit is 90% used; delivery stops when it is reached.']);
    expect(at(9999)).toMatchObject({ remaining: 0.01 });
    expect(at(9999).warnings[0]).toMatch(/100% used/);
    expect(at(10000).warnings).toEqual([expect.stringMatching(/spending limit is reached/)]);
    expect(at(12000)).toMatchObject({ remaining: 0 });
    expect(at(12000).warnings).toEqual([expect.stringMatching(/spending limit is reached/)]);
  });

  it('a disabled account over its cap carries both warnings', () => {
    const health = summarizeAccountHealth({ currency: 'USD', account_status: 2, disable_reason: 3, spend_cap: '100', amount_spent: '100' });
    expect(health.can_deliver).toBe(false);
    expect(health.warnings).toHaveLength(2);
    expect(health.warnings[0]).toContain('DISABLED (reason: RISK_PAYMENT)');
    expect(health.warnings[1]).toMatch(/spending limit is reached/);
  });

  it('a lower-case zero-decimal currency is upper-cased and not divided', () => {
    const health = summarizeAccountHealth({ currency: 'jpy', account_status: '1', spend_cap: '5000', amount_spent: '1200' });
    expect(health).toMatchObject({ currency: 'JPY', can_deliver: true, account_status: 'ACTIVE', spend_cap: 5000, amount_spent: 1200, remaining: 3800 });
  });

  it('is deterministic and does not modify its input', () => {
    const raw = deepFreeze({ id: 'act_9', name: 'Acme', currency: 'USD', account_status: 9, disable_reason: 0, spend_cap: '20000', amount_spent: '19000' });
    const first = summarizeAccountHealth(raw);
    expect(summarizeAccountHealth(raw)).toEqual(first);
    expect(first.warnings).toHaveLength(2);
  });
});

describe('ENG-3461 learning phase: empty and malformed payloads', () => {
  const EMPTY = { ad_sets: [], summary: { total: 0, learning: 0, success: 0, learning_limited: 0, unknown: 0 } };

  it.each([undefined, null, []])('%p ad sets give an empty summary', (adSets) => {
    expect(summarizeLearningPhase(adSets as any)).toEqual(EMPTY);
  });

  it('rows that are not ad sets are counted as UNKNOWN, not dropped and not thrown on', () => {
    const out = summarizeLearningPhase([null, undefined, 'x', 7, {}, { id: 5, learning_stage_info: 'LEARNING' }] as any);
    expect(out.summary).toEqual({ total: 6, learning: 0, success: 0, learning_limited: 0, unknown: 6 });
    expect(out.ad_sets.map((r) => r.ad_set_id)).toEqual(['', '', '', '', '', '5']);
    out.ad_sets.forEach((r) => expect(r.note).toMatch(/no learning status/));
  });

  it('status is case-insensitive; an unlisted status is UNKNOWN; counts always add up to total', () => {
    const out = summarizeLearningPhase([
      { id: '1', learning_stage_info: { status: 'learning' } },
      { id: '2', learning_stage_info: { status: 'Success' } },
      { id: '3', learning_stage_info: { status: 'fail' } },
      { id: '4', learning_stage_info: { status: 'WAIVING' } },
      { id: '5', learning_stage_info: { status: 123 } },
    ]);
    expect(out.ad_sets.map((r) => r.learning_status)).toEqual(['LEARNING', 'SUCCESS', 'FAIL', 'UNKNOWN', 'UNKNOWN']);
    const { total, learning, success, learning_limited: limited, unknown } = out.summary;
    expect(learning + success + limited + unknown).toBe(total);
    expect(out.summary).toEqual({ total: 5, learning: 1, success: 1, learning_limited: 1, unknown: 2 });
  });

  it.each([[0], [-5], ['abc'], [null], [undefined], [NaN]])('last_sig_edit_ts %p is omitted rather than rendered as a bogus date', (ts) => {
    const [row] = summarizeLearningPhase([{ id: '1', learning_stage_info: { status: 'LEARNING', last_sig_edit_ts: ts } }]).ad_sets;
    expect(row).not.toHaveProperty('last_significant_edit');
  });

  it('a string timestamp and conversions count are converted; absent conversions are omitted', () => {
    const [withBoth, bare] = summarizeLearningPhase([
      { id: '1', learning_stage_info: { status: 'LEARNING', last_sig_edit_ts: '1700000000', conversions: '12' } },
      { id: '2', learning_stage_info: { status: 'SUCCESS' } },
    ]).ad_sets;
    expect(withBoth).toMatchObject({ conversions_in_window: 12, last_significant_edit: '2023-11-14T22:13:20.000Z' });
    expect(bare).not.toHaveProperty('conversions_in_window');
  });

  it('is deterministic and does not modify its input', () => {
    const rows = deepFreeze([{ id: '1', name: 'A', campaign_id: '9', effective_status: 'ACTIVE', learning_stage_info: { status: 'FAIL', conversions: 3 } }]);
    const first = summarizeLearningPhase(rows as any);
    expect(summarizeLearningPhase(rows as any)).toEqual(first);
    expect(first.ad_sets[0].note).toMatch(/Learning limited/);
  });
});

describe('ENG-3461 opportunity score: arguments and malformed edges', () => {
  it.each([undefined, null, {}, { account_id: '1' }])('args %p use the default limit', (args) => {
    expect(parseOpportunityScoreArgs(args)).toBe(DEFAULT_RECOMMENDATIONS);
  });

  it('accepts the limit bounds', () => {
    expect(parseOpportunityScoreArgs({ limit: 1 })).toBe(1);
    expect(parseOpportunityScoreArgs({ limit: MAX_RECOMMENDATIONS })).toBe(MAX_RECOMMENDATIONS);
  });

  it.each([
    ['a string', 'limit=5'], ['an array', [5]], ['an empty array', []], ['a number', 5], ['true', true],
    ['limit 0', { limit: 0 }], ['limit above the maximum', { limit: MAX_RECOMMENDATIONS + 1 }], ['a fractional limit', { limit: 1.5 }],
    ['a string limit', { limit: '5' }], ['a null limit', { limit: null }], ['NaN', { limit: NaN }],
    ['an unknown argument', { fields: 'x' }],
  ])('%s is a refusal', (_label, args) => {
    expect(() => parseOpportunityScoreArgs(args)).toThrow(MetaToolkitRefusal);
  });

  it.each([undefined, null, {}, { data: 'x' }, { data: null }, 'nope', 5])('an edge of %p gives no recommendations and no throw', (edge) => {
    const out = summarizeOpportunityScore('111', undefined, edge, 50);
    expect(out).toMatchObject({ account_id: '111', opportunity_score: null, recommendations: [], summary: { returned: 0 } });
    expect(out.note).toMatch(/no opportunity score/);
    expect(out).not.toHaveProperty('truncated');
  });

  it('skips rows that are not objects and defaults the fields a row is missing', () => {
    const out = summarizeOpportunityScore('111', { opportunity_score: '72' }, {
      data: [null, 'x', 3, [1], { recommendations: [null, 'y', [2], {}, { type: 7, object_ids: 'no', opportunity_score_lift: 'abc', url: '' }] }],
    }, 50);
    expect(out.opportunity_score).toBe(72);
    expect(out.recommendations).toEqual([
      { type: 'UNKNOWN', object_ids: [], opportunity_score_lift: null },
      { type: 'UNKNOWN', object_ids: [], opportunity_score_lift: null },
    ]);
    expect(out).not.toHaveProperty('note');
  });

  it('takes the score from a grouped row when the account node has none, and never passes on recommendation_signature', () => {
    const out = summarizeOpportunityScore('111', {}, {
      data: [{ opportunity_score: 40, recommendations: [{
        type: 'BUDGET', object_ids: [1, '2'], recommendation_signature: 'sig-secret', url: 'https://adsmanager.facebook.com/x',
        recommendation_content: { opportunity_score_lift: '3', lift_estimate: 5, body: 'Raise it' },
      }] }],
    }, 50);
    expect(out.opportunity_score).toBe(40);
    expect(out.recommendations).toEqual([
      { type: 'BUDGET', object_ids: ['1', '2'], opportunity_score_lift: 3, lift_estimate: '5', body: 'Raise it', url: 'https://adsmanager.facebook.com/x' },
    ]);
    expect(JSON.stringify(out)).not.toContain('sig-secret');
  });

  it('a non-numeric score is null with the explanatory note; 0 is a real score', () => {
    expect(summarizeOpportunityScore('1', { opportunity_score: 'high' }, { data: [] }, 50)).toMatchObject({ opportunity_score: null, note: expect.any(String) });
    const zero = summarizeOpportunityScore('1', { opportunity_score: 0 }, { data: [] }, 50);
    expect(zero.opportunity_score).toBe(0);
    expect(zero).not.toHaveProperty('note');
  });

  it('marks truncation when the limit cuts the list or Meta reports another page', () => {
    const recs = [{ type: 'A' }, { type: 'B' }, { type: 'C' }];
    const cut = summarizeOpportunityScore('1', { opportunity_score: 1 }, { data: recs }, 2);
    expect(cut).toMatchObject({ summary: { returned: 2 }, truncated: true });
    expect(cut.recommendations.map((r) => r.type)).toEqual(['A', 'B']);
    expect(summarizeOpportunityScore('1', { opportunity_score: 1 }, { data: recs }, 3)).not.toHaveProperty('truncated');
    expect(summarizeOpportunityScore('1', { opportunity_score: 1 }, { data: recs, paging: { next: 'https://graph.facebook.com/next' } }, 3)).toMatchObject({ truncated: true });
  });
});

describe('ENG-3461 runMetaHealthTool: reads and failures', () => {
  it('the tool-name guard accepts exactly the advertised names', () => {
    expect(META_HEALTH_TOOL_DEFINITIONS.map((d) => d.name)).toEqual([...META_HEALTH_TOOL_NAMES]);
    META_HEALTH_TOOL_NAMES.forEach((name) => expect(isMetaHealthTool(name)).toBe(true));
    ['', 'meta_account_health ', 'META_ACCOUNT_HEALTH', 'toString', 'constructor', 'call_meta_marketing_api'].forEach((name) => expect(isMetaHealthTool(name)).toBe(false));
  });

  it('meta_account_health makes one account-node read, and an unknown status is not deliverable', async () => {
    const { deps, readAccountGraph } = depsReturning({ id: 'act_111', account_status: 555 });
    const out: any = await runMetaHealthTool('meta_account_health', 'u1', '111', undefined, deps);
    expect(readAccountGraph.mock.calls).toEqual([['u1', '111', '', { fields: ACCOUNT_FIELDS }]]);
    expect(out).toMatchObject({ can_deliver: false, account_status: 'UNKNOWN_555' });
  });

  describe('ENG-3608: an answer that cannot be read is a failed read, not a finding', () => {
    it.each([null, undefined, {}, [], 'nope', { id: 'act_111', currency: 'USD' }, { account_status: null }])('meta_account_health with an account answer of %p', async (res) => {
      await expect(runMetaHealthTool('meta_account_health', 'u1', '111', {}, depsReturning(res).deps))
        .rejects.toThrow(new MetaToolkitRefusal('Could not read the ad account from Meta: Meta request failed.'));
    });

    it.each([null, undefined, {}, { data: 'x' }, { data: { 0: {} } }, 'nope'])('an ad set or recommendation list of %p', async (res) => {
      await expect(runMetaHealthTool('meta_learning_phase', 'u1', '111', {}, depsReturning(res).deps))
        .rejects.toThrow(new MetaToolkitRefusal('Could not read ad sets from Meta: Meta request failed.'));
      await expect(runMetaHealthTool('ads_get_opportunity_score', 'u1', '111', {}, depsReturning({ id: 'act_111' }, res).deps))
        .rejects.toThrow(new MetaToolkitRefusal('Could not read recommendations from Meta: Meta request failed.'));
    });

    it.each(META_HEALTH_TOOL_NAMES)("%s keeps Meta's message from an error body, without the token", async (name) => {
      const { deps } = depsReturning({ error: { code: 190, message: 'Malformed access token EAABsecret' } });
      const failure: any = await runMetaHealthTool(name, 'u1', '111', {}, deps).catch((e) => e);
      expect(failure).toBeInstanceOf(MetaToolkitRefusal);
      expect(failure.message).toContain('Malformed access token [redacted]');
      expect(failure.message).not.toContain('EAABsecret');
    });

    it('an account that has no opportunity score still says so', async () => {
      const out: any = await runMetaHealthTool('ads_get_opportunity_score', 'u1', '111', {}, depsReturning({ id: 'act_111' }, { data: [] }).deps);
      expect(out).toMatchObject({ opportunity_score: null, recommendations: [], note: expect.stringMatching(/no opportunity score/) });
    });
  });

  it('meta_learning_phase with a real empty list returns an empty summary', async () => {
    const { deps } = depsReturning({ data: [] });
    const out: any = await runMetaHealthTool('meta_learning_phase', 'u1', '111', {}, deps);
    expect(out).toEqual({ account_id: '111', ad_sets: [], summary: { total: 0, learning: 0, success: 0, learning_limited: 0, unknown: 0 } });
  });

  it('meta_learning_phase asks for every status but DELETED with include_inactive, archived too (ENG-3915), and flags a further page', async () => {
    const { deps, readAccountGraph } = depsReturning({ data: [{ id: '1', learning_stage_info: { status: 'LEARNING' } }], paging: { next: 'https://graph.facebook.com/next' } });
    const out: any = await runMetaHealthTool('meta_learning_phase', 'u1', '111', { include_inactive: true }, deps);
    const filtering = JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'IN_PROCESS', 'WITH_ISSUES'] }]);
    expect(readAccountGraph.mock.calls).toEqual([['u1', '111', 'adsets', { fields: ADSET_FIELDS, limit: '200', filtering }]]);
    expect(out).toMatchObject({ truncated: true, summary: { total: 1, learning: 1 } });
    expect(out.note).toMatch(/first 200 ad sets/);
  });

  it('meta_learning_phase finds the ad sets of an archived campaign with include_inactive (ENG-3915)', async () => {
    // Like Meta: a list without a status filter leaves archived ad sets out.
    const readAccountGraph = jest.fn(async (_u: string, _a: string, _e: string, params: any) => {
      const statuses = JSON.parse(params.filtering ?? '[]').find((f: any) => f.field === 'effective_status')?.value ?? ['ACTIVE', 'PAUSED'];
      return { data: [{ id: '7', campaign_id: '5', effective_status: 'ARCHIVED' }].filter((a) => statuses.includes(a.effective_status)) };
    });
    const all: any = await runMetaHealthTool('meta_learning_phase', 'u1', '111', { campaign_id: '5', include_inactive: true }, { readAccountGraph });
    expect(all.ad_sets).toMatchObject([{ ad_set_id: '7', effective_status: 'ARCHIVED' }]);
    const active: any = await runMetaHealthTool('meta_learning_phase', 'u1', '111', { campaign_id: '5' }, { readAccountGraph });
    expect(active.summary.total).toBe(0);
  });

  it('only include_inactive === true lifts the delivering-only filter', async () => {
    const { deps, readAccountGraph } = depsReturning({ data: [] });
    await runMetaHealthTool('meta_learning_phase', 'u1', '111', { include_inactive: 'true', campaign_id: 123 }, deps);
    expect(JSON.parse(readAccountGraph.mock.calls[0][3].filtering)).toEqual([
      { field: 'campaign.id', operator: 'IN', value: ['123'] },
      { field: 'effective_status', operator: 'IN', value: ['ACTIVE'] },
    ]);
  });

  it.each([['an injection attempt', '1 OR 1=1'], ['an empty id', ''], ['an object', {}], ['null', null]])('campaign_id that is %s is refused before any read', async (_label, campaignId) => {
    const { deps, readAccountGraph } = depsReturning({ data: [] });
    await expect(runMetaHealthTool('meta_learning_phase', 'u1', '111', { campaign_id: campaignId }, deps)).rejects.toThrow(MetaToolkitRefusal);
    expect(readAccountGraph).not.toHaveBeenCalled();
  });

  it('ads_get_opportunity_score validates before reading, then reads the node and the edge with no parameters', async () => {
    const bad = depsReturning();
    await expect(runMetaHealthTool('ads_get_opportunity_score', 'u1', '111', { limit: 0 }, bad.deps)).rejects.toThrow(MetaToolkitRefusal);
    expect(bad.readAccountGraph).not.toHaveBeenCalled();

    const { deps, readAccountGraph } = depsReturning({ opportunity_score: 88 }, { data: [{ recommendations: [{ type: 'A' }, { type: 'B' }] }] });
    const out: any = await runMetaHealthTool('ads_get_opportunity_score', 'u1', '111', { limit: 1 }, deps);
    expect(readAccountGraph.mock.calls).toEqual([
      ['u1', '111', '', { fields: OPPORTUNITY_SCORE_FIELDS }],
      ['u1', '111', 'recommendations', {}],
    ]);
    expect(out).toMatchObject({ account_id: '111', opportunity_score: 88, summary: { returned: 1 }, truncated: true });
  });

  it.each([
    ['meta_account_health', {}, 'the ad account'],
    ['meta_learning_phase', {}, 'ad sets'],
    ['ads_get_opportunity_score', {}, 'the ad account'],
  ] as const)('%s: a failed Graph read is a refusal naming what could not be read', async (name, args, what) => {
    const readAccountGraph = jest.fn().mockRejectedValue(Object.assign(new Error('Request failed with status code 400'), { metaError: { message: 'Unsupported get request' } }));
    const run = runMetaHealthTool(name, 'u1', '111', args, { readAccountGraph });
    await expect(run).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(run).rejects.toThrow(`Could not read ${what} from Meta: Unsupported get request.`);
  });

  it('a recommendations failure after a good account read is still a refusal, not a partial answer', async () => {
    const readAccountGraph = jest.fn().mockResolvedValueOnce({ opportunity_score: 50 }).mockRejectedValueOnce(new Error('socket hang up'));
    await expect(runMetaHealthTool('ads_get_opportunity_score', 'u1', '111', {}, { readAccountGraph }))
      .rejects.toThrow('Could not read recommendations from Meta: socket hang up.');
  });

  it.each([[undefined], [null], ['a string'], [{}]])('a rejection of %p still becomes a refusal with a generic reason', async (thrown) => {
    const readAccountGraph = jest.fn().mockRejectedValue(thrown);
    await expect(runMetaHealthTool('meta_account_health', 'u1', '111', {}, { readAccountGraph }))
      .rejects.toThrow('Could not read the ad account from Meta: Meta request failed.');
  });
});

describe('ENG-3461 curated help lookup', () => {
  const publicShape = (a: (typeof META_HELP_ARTICLES)[number]) => ({ title: a.title, url: a.url, summary: a.summary });
  const expectedFor = (pred: (a: (typeof META_HELP_ARTICLES)[number]) => boolean) => META_HELP_ARTICLES.filter(pred).map(publicShape);

  it('every advertised topic alias resolves to its article, in any case and spacing', () => {
    for (const article of META_HELP_ARTICLES) {
      for (const alias of article.topics) {
        const expected = expectedFor((a) => (a.topics as readonly string[]).includes(alias));
        expect(getMetaHelpArticles({ topic: alias })).toEqual({ found: true, articles: expected });
        expect(getMetaHelpArticles({ topic: `  ${alias.toUpperCase().replace(/ /g, ' \t ')}\n` })).toEqual({ found: true, articles: expected });
      }
    }
  });

  it('every listed error code resolves as code and as subcode', () => {
    for (const code of new Set(META_HELP_ARTICLES.flatMap((a) => [...a.codes]))) {
      const expected = expectedFor((a) => (a.codes as readonly string[]).includes(code));
      expect(expected.length).toBeGreaterThan(0);
      expect(getMetaHelpArticles({ code })).toEqual({ found: true, articles: expected });
      expect(getMetaHelpArticles({ subcode: code })).toEqual({ found: true, articles: expected });
    }
  });

  it('a topic and a code that point at different articles return both once, in index order', () => {
    const out = getMetaHelpArticles({ topic: 'permissions', code: '80004' });
    expect(out.articles.map((a) => a.url)).toEqual(META_HELP_ARTICLES.map((a) => a.url));
    expect(new Set(out.articles.map((a) => a.url)).size).toBe(out.articles.length);
  });

  it('results carry only title, url and summary, and are copies of the index entries', () => {
    const out = getMetaHelpArticles({ topic: 'backoff' });
    out.articles.forEach((a) => expect(Object.keys(a).sort()).toEqual(['summary', 'title', 'url']));
    (out.articles[0] as any).url = 'https://evil.test';
    expect(getMetaHelpArticles({ topic: 'backoff' }).articles[0].url).toBe('https://developers.facebook.com/docs/graph-api/overview/rate-limiting/');
  });

  it.each([
    { topic: 'how do I get rich' }, { topic: 'rate' }, { topic: 'rate limiting!' }, { topic: 'toString' }, { topic: '__proto__' },
    { topic: 'hasOwnProperty' }, { code: '0' }, { subcode: '00004' }, { code: '99999999999999999999' },
  ])('unknown query %o is a structured "nothing found", with no article and no guessed URL', (args) => {
    const out = getMetaHelpArticles(args);
    expect(out).toEqual({ found: false, articles: [], message: 'No curated article for this topic or error code.' });
    expect(JSON.stringify(out)).not.toMatch(/https?:/);
  });

  it.each([
    ['no arguments', {}],
    ['an empty topic', { topic: '' }],
    ['a whitespace topic', { topic: ' \n\t ' }],
    ['a numeric topic', { topic: 17 }],
    ['a null topic', { topic: null }],
    ['an undefined topic', { topic: undefined }],
    ['an array topic', { topic: ['errors'] }],
    ['an object topic', { topic: { toString: () => 'errors' } }],
    ['a topic that cannot be stringified', { topic: { toString: 1 } }],
    ['a boolean code', { code: true }],
    ['a numeric code', { code: 4 }],
    ['a negative code', { code: '-4' }],
    ['a decimal code', { code: '4.0' }],
    ['a padded code', { code: '4 ' }],
    ['an empty subcode', { subcode: '' }],
    ['a valid topic beside a bad code', { topic: 'errors', code: 'abc' }],
    ['an unsupported argument', { topic: 'errors', limit: 5 }],
    ['an inherited-name argument', { topic: 'errors', constructor: 'x' }],
  ])('%s is a MetaToolkitRefusal (a tool-level message), never another error type', (_label, args) => {
    let thrown: unknown;
    try {
      getMetaHelpArticles(args as any);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MetaToolkitRefusal);
    expect((thrown as Error).message).not.toMatch(/https?:/);
  });

  it('called with no argument at all it asks for a topic or code', () => {
    expect(() => getMetaHelpArticles()).toThrow('Provide a topic, code, or subcode.');
  });

  it('does not modify its arguments or the index', () => {
    const args = deepFreeze({ topic: '  Rate   Limits ', code: '190' });
    const before = JSON.stringify(META_HELP_ARTICLES);
    expect(getMetaHelpArticles(args).found).toBe(true);
    expect(JSON.stringify(META_HELP_ARTICLES)).toBe(before);
  });

  it('the advertised schema matches what the lookup accepts', () => {
    const { properties, anyOf, additionalProperties } = HELP_ARTICLE_DEFINITION.inputSchema;
    expect(Object.keys(properties).sort()).toEqual(['code', 'subcode', 'topic']);
    expect(additionalProperties).toBe(false);
    expect(anyOf).toEqual([{ required: ['topic'] }, { required: ['code'] }, { required: ['subcode'] }]);
    expect(new RegExp(properties.code.pattern).test('4.0')).toBe(false);
    expect(new RegExp(properties.subcode.pattern).test('1487390')).toBe(true);
  });
});
