/** ENG-3723: a Google Ads report refuses an argument it doesn't take, instead of answering for other days or every campaign. */
import { assertGoogleToolkitCall, executeGoogleToolkitRead, getGoogleToolkitManifest } from '../googleToolkitManifest';
import { MetaToolkitRefusal } from '../metaToolkitErrors';

const REPORT = 'call_google_ads_reporting_api';
const report = (args: Record<string, unknown>) => {
  const execute = jest.fn().mockResolvedValue({ success: true });
  const answer = executeGoogleToolkitRead(REPORT, { customer_id: '1', mode: 'dashboard', ...args }, { userId: 'u1' }, { execute } as any);
  return { answer, execute };
};

it.each([
  [{ campaign_id: '999' }, 'campaign_id'],
  [{ since: '2025-01-01', until: '2025-12-31' }, 'since, until'],
  [{ mode: 'raw', query: 'SELECT campaign.id FROM campaign', account_id: '2' }, 'account_id'],
  [{ mode: 'serving_chain', timeframe: 0 }, 'timeframe'],
  [{ constructor: 'x' }, 'constructor'],
])('refuses %j before Google is asked', async (args, names) => {
  const { answer, execute } = report(args);
  await expect(answer).rejects.toThrow(new MetaToolkitRefusal(`${REPORT} does not take ${names}.`));
  expect(execute).not.toHaveBeenCalled();
});

it.each(['dashboard', 'raw', 'serving_chain'])('takes every advertised argument in %s', (mode) => {
  const { properties } = getGoogleToolkitManifest().find((t: any) => t.name === REPORT).inputSchema;
  expect(Object.keys(properties)).toEqual(expect.arrayContaining(['customer_id', 'mode', 'query', 'campaign_ids', 'date_preset']));
  const args = Object.fromEntries(Object.keys(properties).map((key) => [key, 'x']));
  expect(() => assertGoogleToolkitCall(REPORT, { ...args, mode })).not.toThrow();
});

it.each([undefined, null, '', false])('an unknown argument that is %p does not stop the call', async (empty) => {
  const { answer, execute } = report({ since: empty });
  await expect(answer).resolves.toEqual({ success: true });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('still refuses client_id with its own sentence', async () => {
  await expect(report({ client_id: 'c1' }).answer).rejects.toThrow('client_id is not available to external Google Ads toolkit callers.');
});
