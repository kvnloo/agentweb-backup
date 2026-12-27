/**
 * ENG-3860: a picture address a caller chose is never requested when it leads inside our own network. DNS and the HTTP client are
 * mocked; the guard itself (utils/ssrfGuard, utils/callerUrlFetch) is real.
 */
const mockGet = jest.fn();
const mockPost = jest.fn();
const mockLookup = jest.fn();
const mockStream = jest.fn();
jest.mock('axios', () => {
  const get = (url: string, config: any) => mockGet(url, config);
  return { __esModule: true, default: { get, post: mockPost }, get, post: mockPost };
});
jest.mock('dns/promises', () => ({ lookup: (...a: unknown[]) => mockLookup(...a) }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn().mockResolvedValue({}) }, orgDb: { getOrgById: jest.fn() } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn().mockResolvedValue(null) } }));
jest.mock('../services/usageRecorderService', () => ({ recordUsage: jest.fn(), meterUserUsage: jest.fn() }));
jest.mock('../utils/secretsManager', () => ({
  getSecret: jest.fn().mockResolvedValue(JSON.stringify({ apiKey: 'k', endpoint: 'https://agentweb-imagegen-prod.services.ai.azure.com' })),
}));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn().mockResolvedValue({ success: true, url: 'https://s3/out.png' }) }));
jest.mock('../utils/llmClients', () => ({
  getGeminiClient: jest.fn().mockResolvedValue({ models: { generateContentStream: (...a: unknown[]) => mockStream(...a) } }),
  getOpenAIClient: jest.fn(),
}));

import sharp from 'sharp';
import { ImageService } from '../services/imageGeneration';
import { removeC2PAFromImage, removeImageBackground } from '../emma/impl/mediaVideo';
import { CALLER_URL_BLOCKED_MESSAGE } from '../utils/callerUrlFetch';

const MODELS = ['gemini-3-pro-image', 'gemini-2.5-flash-image', 'gpt-image-2', 'gen4_image'];
const service = new ImageService();
const generate = (imageModel: string, extra: Record<string, unknown>) =>
  service.generateImage({ prompt: 'p', filename: 'o.png', userId: 'u1', size: '1024x1024', imageModel, ...extra } as any);
let png: Buffer;
const sentImage = () => {
  const { contents } = mockStream.mock.calls[0][0];
  return contents[0].parts.find((p: any) => p.inlineData).inlineData;
};

beforeAll(async () => {
  png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer();
});
beforeEach(() => {
  jest.clearAllMocks();
  mockLookup.mockImplementation(async (host: string) => [{ address: host.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }]);
  mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, data: png });
  mockPost.mockResolvedValue({ status: 200, data: { data: [{ b64_json: png.toString('base64') }] } });
  mockStream.mockImplementation(async () => (async function* () {
    yield { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } }] };
  })());
});

describe('an address inside our own network', () => {
  it.each(MODELS.flatMap((m) => [
    [m, 'http://169.254.169.254/latest/meta-data/'],
    [m, 'http://localhost:6379/timeout'],
    [m, 'http://inside.example.com/network.png'],
  ]))('%s does not request %s', async (model, url) => {
    for (const input of [{ inputImages: [url] }, { logoImage: url }]) {
      const result = await generate(model, input);
      expect(result).toMatchObject({ success: false, errorClass: 'invalid_args' });
      expect(result.error).toContain(CALLER_URL_BLOCKED_MESSAGE);
    }
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockStream).not.toHaveBeenCalled();
  });

  it.each(MODELS)('%s does not follow a redirect to one', async (model) => {
    mockGet.mockResolvedValue({ status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' });
    expect(await generate(model, { inputImages: ['https://example.com/a.png'] })).toMatchObject({ success: false, errorClass: 'invalid_args' });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('is refused by the C2PA and background tools too', async () => {
    for (const tool of [removeC2PAFromImage, removeImageBackground]) {
      expect(await tool('http://localhost/a.png', 'a.png', 'u1')).toMatchObject({ success: false, error: CALLER_URL_BLOCKED_MESSAGE, errorClass: 'invalid_args' });
    }
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('pictures that worked before', () => {
  it.each(MODELS.slice(0, 3))('%s gets a public picture, asked for with the same user agent', async (model) => {
    expect(await generate(model, { inputImages: ['https://example.com/a.png'] })).toMatchObject({ success: true });
    expect(mockGet.mock.calls[0][1].headers['User-Agent']).toBe('Mozilla/5.0 (compatible; AgentWeb/1.0)');
  });

  it('follows a redirect to another public address', async () => {
    mockGet.mockResolvedValueOnce({ status: 303, headers: { location: 'https://drive.usercontent.example.com/x' }, data: '' });
    expect(await generate(MODELS[0], { inputImages: ['https://drive.example.com/uc?id=1'] })).toMatchObject({ success: true });
    expect(sentImage()).toEqual({ mimeType: 'image/png', data: png.toString('base64') });
  });

  it('converts an SVG logo, also when its type names a charset', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>');
    mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/svg+xml; charset=utf-8' }, data: svg });
    expect(await generate(MODELS[0], { logoImage: 'https://example.com/logo' })).toMatchObject({ success: true });
    expect(sentImage().mimeType).toBe('image/png');
    expect(Buffer.from(sentImage().data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it.each(MODELS.slice(0, 3))('%s reads a data: picture without a request', async (model) => {
    expect(await generate(model, { inputImages: [`data:image/png;base64,${png.toString('base64')}`] })).toMatchObject({ success: true });
    expect(mockGet).not.toHaveBeenCalled();
  });
});

it('sends a data: picture with the type it names', async () => {
  await generate(MODELS[0], { inputImages: ['data:image/jpeg;base64,/9j/'] });
  expect(sentImage().mimeType).toBe('image/jpeg');
});

it.each([removeC2PAFromImage, removeImageBackground])('the C2PA and background tools read a DATA: picture in capitals', async (tool) => {
  const large = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'white' } }).composite([{ input: png, left: 18, top: 18 }]).png().toBuffer();
  expect(await tool(`DATA:image/PNG;base64,${large.toString('base64')}`, 'a.png', 'u1')).toMatchObject({ success: true });
  expect(mockGet).not.toHaveBeenCalled();
});

it('refuses a data: picture over 40 MB', async () => {
  const result = await generate(MODELS[0], { inputImages: [`data:image/png;base64,${'A'.repeat(56 * 1024 * 1024)}`] });
  expect(result).toMatchObject({ success: false, errorClass: 'invalid_args' });
});

it('refuses a picture over 40 MB', async () => {
  mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png', 'content-length': String(41 * 1024 * 1024) }, data: png });
  const result = await generate(MODELS[0], { inputImages: ['https://example.com/a.png'] });
  expect(result).toMatchObject({ success: false, errorClass: 'invalid_args' });
  expect(result.error).toContain('larger than');
});

it('still says to check the address when the download itself fails', async () => {
  mockGet.mockRejectedValue(new Error('Request failed with status code 404'));
  const result = await generate(MODELS[0], { inputImages: ['https://example.com/a.png'] });
  expect(result.error).toContain('status code 404. Please check if the image URL is accessible.');
});
