/**
 * ENG-3776: the page behind an ad is fetched from the address that was checked. With a second DNS
 * lookup for the request, whoever runs that page's DNS could send the request into our own network.
 */
const mockLookup = jest.fn();
jest.mock('dns/promises', () => ({ lookup: (...args: unknown[]) => mockLookup(...args) }));
const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...args: unknown[]) => mockGet(...args) } }));

import { checkUrlTracking } from '../services/googleAdsTrackingPreflight';
import { defaultFetchHtml } from '../services/metaTrackingPreflight';

const ADDRESS: Record<string, string> = { 'shop.example': '93.184.216.34', 'www.shop.example': '93.184.216.35', 'inside.example': '169.254.169.254' };

/** The address a request connects to: what its `lookup` answers. Without one, DNS is asked again. */
const connectsTo = (options: any): string | undefined => {
  let address: string | undefined;
  options.lookup?.('any', {}, (_err: unknown, a: string) => { address = a; });
  return address;
};

const CHECKS: Array<[string, (url: string) => Promise<unknown>]> = [
  ['Google', (url) => checkUrlTracking(url).then((r) => { if (r.error) throw new Error(r.error); return r; })],
  ['Meta', (url) => defaultFetchHtml(url)],
];

describe.each(CHECKS)('ENG-3776: %s check', (_name, check) => {
  beforeEach(() => {
    mockGet.mockReset();
    mockLookup.mockReset().mockImplementation(async (host: string) => [{ address: ADDRESS[host], family: 4 }]);
  });

  it('connects to the checked address, also after a redirect', async () => {
    mockGet
      .mockResolvedValueOnce({ status: 301, headers: { location: 'https://www.shop.example/' }, data: '' })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: '<p>hi</p>' });
    await check('https://shop.example/');
    expect(mockGet.mock.calls.map(([url, options]) => [url, connectsTo(options)])).toEqual([
      ['https://shop.example/', '93.184.216.34'],
      ['https://www.shop.example/', '93.184.216.35'],
    ]);
  });

  it('still refuses a redirect to an internal address before any request to it', async () => {
    mockGet.mockResolvedValueOnce({ status: 302, headers: { location: 'http://inside.example/' }, data: '' });
    await expect(check('https://shop.example/')).rejects.toThrow('private/internal');
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

it('ENG-3776: the Meta check retries at the same checked address', async () => {
  mockLookup.mockReset().mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]).mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  mockGet.mockReset()
    .mockRejectedValueOnce(Object.assign(new Error('timeout of 25000ms exceeded'), { code: 'ECONNABORTED' }))
    .mockResolvedValueOnce({ status: 200, headers: {}, data: 'ok' });
  await expect(defaultFetchHtml('https://shop.example/')).resolves.toBe('ok');
  expect(mockGet.mock.calls.map(([, options]) => connectsTo(options))).toEqual(['93.184.216.34', '93.184.216.34']);
});
