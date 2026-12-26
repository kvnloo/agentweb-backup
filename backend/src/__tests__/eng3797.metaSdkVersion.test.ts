/** ENG-3797: Meta's library has a Graph version built in. Its calls must follow META_API_VERSION. Real library; only axios' network is replaced. */
import axios from 'axios';
import { metaService } from '../services/metaService';

const calls: string[] = [];
const network = axios.defaults.adapter;
const before = process.env.META_API_VERSION;

beforeEach(() => {
  calls.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  axios.defaults.adapter = async (config) => {
    const { hostname, pathname } = new URL(config.url!);
    calls.push(`${config.method!.toUpperCase()} ${hostname}${pathname}`);
    const data = config.method === 'get' && pathname.endsWith('/campaigns') ? { data: [] } : { id: '5', account_id: '1', success: true };
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };
});
afterEach(() => {
  axios.defaults.adapter = network;
  jest.restoreAllMocks();
  if (before === undefined) delete process.env.META_API_VERSION;
  else process.env.META_API_VERSION = before;
});

const list = () => metaService.listCampaigns('1', 't');
const create = () => metaService.createCampaign('1', 't', { name: 'Test', objective: 'OUTCOME_TRAFFIC' } as any);
const update = () => metaService.updateCampaign('t', '5', { name: 'New name' }, '1');

it.each([[undefined, 'v25.0'], ['v27.0', 'v27.0']])('with META_API_VERSION %s, reads and writes go to %s', async (setting, version) => {
  if (setting === undefined) delete process.env.META_API_VERSION;
  else process.env.META_API_VERSION = setting;
  await list();
  await create();
  await update();
  expect(calls).toEqual(expect.arrayContaining([
    `GET graph.facebook.com/${version}/act_1/campaigns`,
    `POST graph.facebook.com/${version}/act_1/campaigns`,
    `POST graph.facebook.com/${version}/5`,
  ]));
  expect(calls.filter((call) => !call.includes(`graph.facebook.com/${version}/`))).toEqual([]);
});

it('a changed setting applies to the next call', async () => {
  process.env.META_API_VERSION = 'v26.0';
  await list();
  process.env.META_API_VERSION = 'v27.0';
  await list();
  expect(calls).toEqual(['GET graph.facebook.com/v26.0/act_1/campaigns', 'GET graph.facebook.com/v27.0/act_1/campaigns']);
});
