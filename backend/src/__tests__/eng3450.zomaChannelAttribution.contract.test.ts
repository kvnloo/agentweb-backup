/**
 * ENG-3450: input-shape contract for zomaChannelAttribution.ts. The module is pure; nothing is mocked.
 * eng2886.channelAttribution.test.ts covers the happy path; this file covers missing, malformed and hostile input.
 */
import {
  LAUNCH_CHANNELS,
  buildTrackedLink,
  classifyAcquisitionSource,
  isLaunchChannel,
  summarizeFunnel,
  type AcquisitionInput,
  type AttributedChannel,
  type FunnelRecord,
} from '../services/zomaChannelAttribution';

const ATTRIBUTED: readonly string[] = [...LAUNCH_CHANNELS, 'direct', 'other'];
const classify = (input: unknown) => classifyAcquisitionSource(input as AcquisitionInput);

describe('classifyAcquisitionSource: missing parameters', () => {
  it.each([
    ['nothing at all', {}],
    ['nulls', { utm_source: null, utm_medium: null, ref: null, referrer: null }],
    ['undefineds', { utm_source: undefined, ref: undefined, referrer: undefined }],
    ['empty strings', { utm_source: '', ref: '', referrer: '' }],
    ['whitespace only', { utm_source: '   ', ref: '\t', referrer: '' }],
    ['only utm_medium', { utm_medium: 'social' }],
  ])('%s is direct', (_name, input) => {
    expect(classify(input)).toBe('direct');
  });

  it.each([
    ['no input', undefined],
    ['null', null],
    ['a string', 'linkedin'],
    ['a number', 7],
    ['an array', ['linkedin']],
  ])('%s instead of an object is direct, not a throw', (_name, input) => {
    expect(classify(input)).toBe('direct');
  });
});

describe('classifyAcquisitionSource: malformed parameters never throw and never leave the taxonomy', () => {
  const malformed: Array<[string, unknown]> = [
    ['a repeated query parameter (array)', { utm_source: ['linkedin', 'x'] }],
    ['a number', { utm_source: 42 }],
    ['an object', { utm_source: { source: 'linkedin' } }],
    ['true', { utm_source: true }],
    ['ref as an array', { ref: ['founder'] }],
    ['ref as a number', { ref: 0 }],
    ['referrer as an array', { referrer: ['https://x.com'] }],
    ['referrer as a number', { referrer: 12 }],
    ['referrer as an object', { referrer: { href: 'https://x.com' } }],
    ['everything wrong at once', { utm_source: 1, ref: {}, referrer: [] }],
  ];

  it.each(malformed)('%s', (_name, input) => {
    let result: unknown;
    expect(() => {
      result = classify(input);
    }).not.toThrow();
    expect(ATTRIBUTED).toContain(result);
  });

  it('a malformed utm_source does not hide a valid ref', () => {
    expect(classify({ utm_source: ['linkedin'], ref: 'producthunt' })).toBe('product_hunt');
  });

  it('a malformed utm_source and ref do not hide a valid referrer', () => {
    expect(classify({ utm_source: 5, ref: {}, referrer: 'https://www.reddit.com/r/ads' })).toBe('community');
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'])(
    'utm_source %p (an inherited object property name) is other, not a function',
    (name) => {
      expect(classify({ utm_source: name })).toBe('other');
    },
  );

  it.each(['constructor', 'toString', '__proto__'])('ref %p is not a channel', (name) => {
    expect(classify({ ref: name })).toBe('direct');
  });

  it.each([
    ['not a url', 'not a url'],
    ['a bare host', 'linkedin.com'],
    ['a path', '/pricing'],
    ['a scheme only', 'https://'],
    ['a javascript: url', 'javascript:alert(1)'],
    ['a mailto: url', 'mailto:someone@linkedin.com'],
  ])('referrer that is %s is other', (_name, referrer) => {
    expect(classify({ referrer })).toBe('other');
  });

  it('a lookalike host is not the channel it imitates', () => {
    expect(classify({ referrer: 'https://linkedin.com.evil.example/feed' })).toBe('other');
    expect(classify({ referrer: 'https://notlinkedin.com/feed' })).toBe('other');
    expect(classify({ referrer: 'https://ex.com/' })).toBe('other');
  });
});

describe('classifyAcquisitionSource: known sources are normalized', () => {
  it.each<[string, AttributedChannel]>([
    ['LinkedIn', 'linkedin'],
    ['  linkedin.com  ', 'linkedin'],
    ['LI', 'linkedin'],
    ['Twitter', 'x'],
    ['X', 'x'],
    ['t.co', 'x'],
    ['Product Hunt', 'product_hunt'],
    ['product-hunt', 'product_hunt'],
    ['PH', 'product_hunt'],
    ['Founder Referral', 'founder_referral'],
    ['founder-referral', 'founder_referral'],
    ['referral', 'founder_referral'],
    ['Slack', 'community'],
    ['discord', 'community'],
    ['reddit.com', 'community'],
    ['Newsletter', 'email'],
    ['agencies', 'agency'],
    ['Partners', 'partner'],
  ])('utm_source %p is %s', (source, channel) => {
    expect(classify({ utm_source: source })).toBe(channel);
    expect(classify({ ref: source })).toBe(channel);
  });

  it.each<[string, AttributedChannel]>([
    ['https://www.linkedin.com/feed', 'linkedin'],
    ['https://lnkd.in/abc', 'linkedin'],
    ['https://mobile.twitter.com/home', 'x'],
    ['https://X.com/zoma', 'x'],
    ['https://t.co/abc', 'x'],
    ['https://www.producthunt.com/posts/zoma', 'product_hunt'],
    ['https://old.reddit.com/r/ppc', 'community'],
    ['https://discord.gg/abc', 'community'],
    ['https://app.slack.com/client', 'community'],
    ['https://mail.google.com/mail/u/0', 'email'],
    ['https://outlook.office.com/mail', 'email'],
  ])('referrer %p is %s', (referrer, channel) => {
    expect(classify({ referrer })).toBe(channel);
  });

  it('precedence: utm_source, then ref, then referrer', () => {
    expect(classify({ utm_source: 'email', ref: 'linkedin', referrer: 'https://t.co/a' })).toBe('email');
    expect(classify({ ref: 'linkedin', referrer: 'https://t.co/a' })).toBe('linkedin');
    // An unknown utm_source is "other" even with a recognizable referrer: explicit tagging wins.
    expect(classify({ utm_source: 'billboard', referrer: 'https://t.co/a' })).toBe('other');
    // A known ref still wins over an unknown utm_source.
    expect(classify({ utm_source: 'billboard', ref: 'ph' })).toBe('product_hunt');
  });
});

describe('isLaunchChannel', () => {
  it.each(['direct', 'other', 'LinkedIn', '', 'constructor', 'toString', null, undefined, 0, ['x'], { channel: 'x' }])('%p is not a launch channel', (value) => {
    expect(isLaunchChannel(value)).toBe(false);
  });

  it('every listed channel is one', () => {
    for (const channel of LAUNCH_CHANNELS) expect(isLaunchChannel(channel)).toBe(true);
  });
});

describe('buildTrackedLink', () => {
  it.each(['direct', 'other', 'constructor', 'toString', '', null, undefined, 3])('refuses the non-channel %p', (channel) => {
    expect(() => buildTrackedLink('https://zoma.ai', channel as never)).toThrow(/Unknown launch channel/);
  });

  it('falls back to the default campaign when the campaign slugs to nothing', () => {
    const url = new URL(buildTrackedLink('https://zoma.ai', 'x', { campaign: '!!!' }));
    expect(url.searchParams.get('utm_campaign')).toBe('zoma_launch');
  });

  it('leaves utm_content off when the content slugs to nothing', () => {
    const url = new URL(buildTrackedLink('https://zoma.ai', 'x', { content: '???' }));
    expect(url.searchParams.has('utm_content')).toBe(false);
  });

  it('replaces utm values already on the base url and keeps other parameters', () => {
    const url = new URL(buildTrackedLink('https://zoma.ai/?utm_source=old&keep=1', 'email'));
    expect(url.searchParams.getAll('utm_source')).toEqual(['email']);
    expect(url.searchParams.get('keep')).toBe('1');
  });

  it('a link built for each channel classifies back to that channel', () => {
    for (const channel of LAUNCH_CHANNELS) {
      const url = new URL(buildTrackedLink('https://zoma.ai', channel, { campaign: 'Launch Week!', content: 'Matt S' }));
      expect(classify({ utm_source: url.searchParams.get('utm_source') })).toBe(channel);
      expect(url.searchParams.get('utm_campaign')).toBe('launch-week');
      expect(url.searchParams.get('utm_content')).toBe('matt-s');
    }
  });
});

describe('summarizeFunnel', () => {
  const record = (accountId: string, channel: unknown, signedUp = false, firstAdLaunched = false): FunnelRecord =>
    ({ accountId, channel, signedUp, firstAdLaunched }) as FunnelRecord;

  it('no records gives a zero row for every channel, direct and other', () => {
    const out = summarizeFunnel([]);
    expect(Object.keys(out).sort()).toEqual([...ATTRIBUTED].sort());
    for (const row of Object.values(out)) expect(row).toEqual({ visitors: 0, signups: 0, firstAds: 0 });
  });

  it.each(['tiktok', 'constructor', 'toString', '__proto__', undefined, null, 5])('a record with the unknown channel %p is counted under other', (channel) => {
    const objectPrototypeKeys = Object.getOwnPropertyNames(Object.prototype).sort();
    const out = summarizeFunnel([record('a1', channel, true, true)]);
    expect(out.other).toEqual({ visitors: 1, signups: 1, firstAds: 1 });
    expect(Object.keys(out).sort()).toEqual([...ATTRIBUTED].sort());
    // Nothing was written onto Object or its prototype.
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(objectPrototypeKeys);
    expect((Object as unknown as Record<string, unknown>).visitors).toBeUndefined();
    expect(({} as Record<string, unknown>).visitors).toBeUndefined();
  });

  it('a duplicate account is counted once, under its first channel, with later progress kept', () => {
    const out = summarizeFunnel([
      record('a1', 'linkedin'),
      record('a1', 'x', true),
      record('a1', 'email', false, true),
      record('a1', 'linkedin'),
    ]);
    expect(out.linkedin).toEqual({ visitors: 1, signups: 1, firstAds: 1 });
    expect(out.x).toEqual({ visitors: 0, signups: 0, firstAds: 0 });
    expect(out.email).toEqual({ visitors: 0, signups: 0, firstAds: 0 });
  });

  it('a first ad without a signup is not counted as a first ad', () => {
    const out = summarizeFunnel([record('a1', 'partner', false, true)]);
    expect(out.partner).toEqual({ visitors: 1, signups: 0, firstAds: 0 });
  });

  it('does not change the records it is given', () => {
    const records = [record('a1', 'linkedin'), record('a1', 'linkedin', true, true)];
    const before = JSON.stringify(records);
    summarizeFunnel(records);
    expect(JSON.stringify(records)).toBe(before);
  });
});
