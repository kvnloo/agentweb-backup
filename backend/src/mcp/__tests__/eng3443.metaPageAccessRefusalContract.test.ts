/**
 * ENG-3443 (ENG-2912.bj): contract for the pure helpers in `metaPageAccessRefusal.ts`.
 *
 * `eng3129.zomaMetaPageGate.test.ts` exercises these through the write gate. This pins the
 * helpers themselves: which stored Page states count as "no Page at all", which fix steps
 * each state gets, and the shape of the refusal text. No I/O; nothing is mocked.
 */
import {
  META_BUSINESS_PAGES_SETTINGS_URL,
  META_CREATE_PAGE_URL,
  metaHasNoPageAtAll,
  metaPageAccessFixSteps,
  metaPageAccessRefusalText,
} from '../metaPageAccessRefusal';
import { getMetaAdsNoPagesMessage } from '../../utils/metaAdsScope';

const LINK = 'https://zoma.example/connect/meta?t=one-click';
const NOTHING_SENT = 'Nothing was sent to Meta. Reading campaigns and reports still works.';

describe('ENG-3443 metaHasNoPageAtAll', () => {
  it.each([
    ['a recorded existing-ads Page, even with an empty Page list', { existing_ads_page_id: '555', accessible_page_ids: [] }],
    ['a recorded existing-ads Page, even with a zero Page count', { existing_ads_page_id: '555', meta_page_count: 0 }],
    ['a Page list with at least one Page', { accessible_page_ids: ['777'] }],
    ['a never-probed connection', {}],
    ['a null config', null],
    ['an undefined config', undefined],
    ['an incomplete probe that read no Pages (unknown, not zero)', { accessible_page_ids: [], meta_pages_incomplete: true }],
    ['a Page list that is not an array', { accessible_page_ids: 'none' }],
    ['a non-zero Page count with no stored list', { meta_page_count: 2 }],
    ['a Page count stored as the string "0"', { meta_page_count: '0' }],
  ])('is false for %s', (_name, config) => {
    expect(metaHasNoPageAtAll(config as never)).toBe(false);
  });

  it.each([
    ['an empty probed Page list', { accessible_page_ids: [] }],
    ['a zero Page count with no stored list', { meta_page_count: 0 }],
    ['a zero Page count alongside a non-empty list', { accessible_page_ids: ['777'], meta_page_count: 0 }],
    ['an empty existing-ads Page id and an empty list', { existing_ads_page_id: '', accessible_page_ids: [] }],
    ['a non-string existing-ads Page id and an empty list', { existing_ads_page_id: 555, accessible_page_ids: [] }],
    ['a Page list holding only non-string ids', { accessible_page_ids: [777, null] }],
  ])('is true for %s', (_name, config) => {
    expect(metaHasNoPageAtAll(config as never)).toBe(true);
  });
});

describe('ENG-3443 metaPageAccessFixSteps', () => {
  it('no Page at all, with a link: create a Page first, then the one-click link', () => {
    const steps = metaPageAccessFixSteps({ noPage: true, link: LINK });
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain(META_CREATE_PAGE_URL);
    expect(steps[1]).toContain(LINK);
    expect(steps[1]).not.toContain('zoma_status');
    expect(steps.join('\n')).not.toContain(META_BUSINESS_PAGES_SETTINGS_URL);
  });

  it('no Page at all, without a link: points at zoma_status for the reconnect link', () => {
    const steps = metaPageAccessFixSteps({ noPage: true });
    expect(steps[0]).toContain(META_CREATE_PAGE_URL);
    expect(steps[1]).toContain('zoma_status');
    expect(steps[1]).not.toContain('http');
  });

  it('no Page at all ignores a pageId: there is no Page to name', () => {
    expect(metaPageAccessFixSteps({ noPage: true, pageId: '555' }).join('\n')).not.toContain('555');
  });

  it('a known Page: names it and links Business Settings, not Page creation', () => {
    const steps = metaPageAccessFixSteps({ pageId: '555', link: LINK });
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain('Facebook Page 555');
    expect(steps[0]).toContain(META_BUSINESS_PAGES_SETTINGS_URL);
    expect(steps[1]).toContain(LINK);
    expect(steps[2]).toContain('Facebook Page 555');
    expect(steps.join('\n')).not.toContain(META_CREATE_PAGE_URL);
  });

  it('no pageId: generic wording, still links Business Settings, falls back to zoma_status', () => {
    for (const steps of [metaPageAccessFixSteps({ noPage: false }), metaPageAccessFixSteps()]) {
      expect(steps[0]).toContain('the Facebook Page you advertise from');
      expect(steps[0]).toContain(META_BUSINESS_PAGES_SETTINGS_URL);
      expect(steps[0]).not.toMatch(/Facebook Page \d/);
      expect(steps[1]).toContain('zoma_status');
    }
  });

  it('every variant ends by asking the user to report back', () => {
    for (const opts of [{ noPage: true }, { noPage: true, link: LINK }, { pageId: '555' }, {}]) {
      expect(metaPageAccessFixSteps(opts).at(-1)).toBe('Tell me when it is done and I will re-check.');
    }
  });
});

describe('ENG-3443 metaPageAccessRefusalText', () => {
  const lines = (text: string) => text.split('\n');
  const numbered = (text: string) => lines(text).slice(4);

  it('layout: problem, the nothing-sent line, a blank line, "To fix it:", then steps numbered from 1', () => {
    const config = { accessible_page_ids: [] };
    const text = metaPageAccessRefusalText(config, { link: LINK });
    const l = lines(text);
    expect(l[0]).toBe(getMetaAdsNoPagesMessage(config));
    expect(l[1]).toBe(NOTHING_SENT);
    expect(l[2]).toBe('');
    expect(l[3]).toBe('To fix it:');
    const steps = metaPageAccessFixSteps({ link: LINK, noPage: true });
    expect(numbered(text)).toEqual(steps.map((s, i) => `${i + 1}. ${s}`));
  });

  it('an explicit pageId that differs from the recorded existing-ads Page names only the requested Page', () => {
    const text = metaPageAccessRefusalText({ existing_ads_page_id: '555' }, { pageId: '999', link: LINK });
    expect(lines(text)[0]).toBe(
      "Meta Ads access is incomplete for this connection: Facebook Page 999 isn't one of the Pages this connection can currently access.",
    );
    expect(text).not.toContain('555');
    expect(text).toContain(NOTHING_SENT);
    expect(numbered(text)[0]).toMatch(/^1\. .*Facebook Page 999/);
  });

  it('an explicit pageId equal to the recorded Page keeps the canonical message for that Page', () => {
    const config = { existing_ads_page_id: '555' };
    const text = metaPageAccessRefusalText(config, { pageId: '555' });
    expect(lines(text)[0]).toBe(getMetaAdsNoPagesMessage(config));
    expect(text).toContain('Facebook Page 555');
  });

  it('no explicit pageId: the fix steps name the recorded existing-ads Page', () => {
    const text = metaPageAccessRefusalText({ existing_ads_page_id: '555' });
    expect(numbered(text)[0]).toContain('Facebook Page 555');
    expect(text).not.toContain(META_CREATE_PAGE_URL);
  });

  it('a zero-Page connection with no pageId gets the create-a-Page steps', () => {
    const text = metaPageAccessRefusalText({ meta_page_count: 0 });
    expect(numbered(text)[0]).toContain(META_CREATE_PAGE_URL);
    expect(numbered(text).map((s) => s.slice(0, 3))).toEqual(['1. ', '2. ', '3. ', '4. ']);
  });

  it('a null or undefined config still produces a full refusal', () => {
    for (const config of [null, undefined]) {
      const text = metaPageAccessRefusalText(config);
      expect(lines(text)[1]).toBe(NOTHING_SENT);
      expect(numbered(text)).toHaveLength(4);
    }
  });
});
