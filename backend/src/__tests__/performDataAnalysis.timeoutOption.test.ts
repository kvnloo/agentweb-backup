/**
 * ENG-2840 (W2-11a): `performDataAnalysis`'s optional `timeoutMs`. Without it the model request keeps its 20-minute limit (Emma's calls are
 * unchanged); with it the request is limited to that, never longer than 20 minutes; a nonsense value is ignored. Harness from
 * performDataAnalysisFailureClass.test.ts; all data is synthetic.
 */
import axios from 'axios';
import { getSecret } from '../utils/secretsManager';

jest.mock('../utils/callerUrlFetch', () => require('./helpers/callerUrlFetchAxiosBridge').callerUrlFetchViaAxiosMock());
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('@google/generative-ai', () => ({ GoogleGenerativeAI: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../utils/s3Utils', () => ({
  uploadFileToS3: jest.fn().mockResolvedValue({ success: true, url: 'https://example.com/u.png' }),
  getS3ObjectAsString: jest.fn(),
}));
jest.mock('../utils/secretsManager', () => ({ getSecret: jest.fn() }));

import { performDataAnalysis, __resetDataAnalysisConsistencyCacheForTests } from '../emma/impl/searchResearch';

const post = axios.post as jest.Mock;
const TWENTY_MINUTES = 20 * 60 * 1000;

beforeEach(() => {
  jest.clearAllMocks();
  (getSecret as jest.Mock).mockResolvedValue('test-key');
  __resetDataAnalysisConsistencyCacheForTests();
  post.mockResolvedValue({ data: { candidates: [{ content: { parts: [{ text: 'Total: 3' }] } }] } });
});

const requestTimeout = () => post.mock.calls[0][2].timeout;

it('keeps the 20-minute limit when no option is given (Emma\'s calls)', async () => {
  const r = await performDataAnalysis([], 'sum 1 2', 'u1');
  expect(r.success).toBe(true);
  expect(requestTimeout()).toBe(TWENTY_MINUTES);
});

it('uses a shorter limit when one is given', async () => {
  await performDataAnalysis([], 'sum 1 2', 'u1', { timeoutMs: 8 * 60_000 });
  expect(requestTimeout()).toBe(8 * 60_000);
});

it.each([[0], [-5], [NaN], [Infinity], [TWENTY_MINUTES * 3]])('never goes past 20 minutes or accepts nonsense (%p)', async (timeoutMs) => {
  await performDataAnalysis([], 'sum 1 2', 'u1', { timeoutMs });
  expect(requestTimeout()).toBe(TWENTY_MINUTES);
});

it('reports a request that hit the limit as a timeout', async () => {
  post.mockRejectedValueOnce(Object.assign(new Error('timeout of 480000ms exceeded'), { code: 'ECONNABORTED' }));
  const r = await performDataAnalysis([], 'sum 1 2', 'u1', { timeoutMs: 480_000 });
  expect(r.success).toBe(false);
  expect(r.errorClass).toBe('timeout');
});
