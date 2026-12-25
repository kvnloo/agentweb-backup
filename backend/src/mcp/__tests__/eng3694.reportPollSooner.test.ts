/** ENG-3694: a report that Meta finishes quickly is answered sooner, and a slow one is checked as often and as long as before. */
import axios from 'axios';
import { callMetaAdsInsightsApiWrapper } from '../../emma/impl/adsApis';
import * as sandboxPolling from '../../services/agentMode/sandboxPolling';

const realAdapter = axios.defaults.adapter;
let checks = 0;
let waits: number[] = [];
/** Meta says "Job Completed" at check number `doneAt`. */
const run = async (doneAt: number) => {
  axios.defaults.adapter = async (config: any) => {
    const data = config.method === 'post' ? { report_run_id: '9' }
      : String(config.url).endsWith('/insights') ? { data: [{ spend: '5' }] }
        : { async_status: ++checks >= doneAt ? 'Job Completed' : 'Job Running' };
    return { status: 200, data, headers: {}, config, statusText: '' } as any;
  };
  return callMetaAdsInsightsApiWrapper('u1', { account_id: '123', object_type: 'account', fields: ['spend'], date_preset: 'last_7d' },
    { getMetaCredentials: async () => ({ accountId: '123', accessToken: 't' }) } as any);
};

beforeEach(() => {
  checks = 0;
  waits = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const realDelay = sandboxPolling.sandboxAwarePollDelayMs;
  // Record the wait the handler asks for, and don't wait.
  jest.spyOn(sandboxPolling, 'sandboxAwarePollDelayMs').mockImplementation((token, ms) => { waits.push(realDelay(token, ms)); return 0; });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const total = () => waits.reduce((sum, ms) => sum + ms, 0);

it.each([[1, 2000], [2, 5000], [3, 10000], [4, 20000], [5, 30000]])('a report that is done at check %i is answered after %i ms', async (doneAt, after) => {
  expect(await run(doneAt)).toMatchObject({ success: true, totalRows: 1 });
  expect(checks).toBe(doneAt);
  expect(total()).toBe(after);
});

it('a report that never finishes still stops after 10 minutes', async () => {
  expect(await run(Infinity)).toMatchObject({ success: false, error: 'Meta Insights Job timed out.' });
  expect(total()).toBe(600_000);
  expect(checks).toBe(62);
});
