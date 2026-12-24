import { executeSignalsRead } from '../mcp/metaToolkitSignals';
import { executeExperimentRead } from '../mcp/metaToolkitExperiments';

const credentials = { accountId: '123', accessToken: 'fixture-only' };

it('returns event counts only after checking pixel ownership', async () => {
  const data = [{ aggregation: 'event', data: [{ value: 'Purchase', count: 7 }] }];
  const get = jest.fn()
    .mockResolvedValueOnce({ data: { data: [{ id: '42' }] } })
    .mockResolvedValueOnce({ data: { data, paging: { next: credentials.accessToken } } });
  const args = { pixel_id: '42', aggregation: 'event' };
  const result = await executeSignalsRead('ads_get_dataset_stats', args, credentials, { get });
  expect(get.mock.calls[0][0]).toMatch(/\/act_123\/adspixels$/);
  expect(get.mock.calls[1][0]).toMatch(/\/42\/stats$/);
  expect(get.mock.calls[1][1].params.aggregation).toBe('event');
  expect(result).toMatchObject({ data });
  expect(JSON.stringify(result)).not.toContain(credentials.accessToken);
});

// ENG-3607: without a list the read failed, so the answer must not say that the pixel is missing.
it.each([{}, { data: null }])('an unreadable pixel list %j is a failed read, and the pixel is not read', async body => {
  const get = jest.fn().mockResolvedValue({ data: body });
  await expect(executeSignalsRead('ads_get_dataset_stats', { pixel_id: '42' }, credentials, { get }))
    .resolves.toMatchObject({ success: false, message: 'Meta could not complete this read.' });
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([{ data: [{}] }])('refuses incomplete pixel membership %j', async body => {
  const get = jest.fn().mockResolvedValue({ data: body });
  await expect(executeSignalsRead('ads_get_dataset_stats', { pixel_id: '42' }, credentials, { get }))
    .rejects.toThrow(/not in the selected ad account/);
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([403, 429, 503])('does not return transport credentials on signals error %i', async status => {
  const get = jest.fn().mockRejectedValue({ response: { status, data: { error: { message: 'unavailable' } } }, config: credentials });
  const result = await executeSignalsRead('ads_get_datasets', {}, credentials, { get });
  expect(result).toMatchObject({ success: false, error: 'unavailable', code: status });
  expect(JSON.stringify(result)).not.toContain(credentials.accessToken);
});

it.each([403, 429, 503])('normalizes experiment list failures without credentials: %i', async status => {
  const get = jest.fn().mockRejectedValue({ response: { status, data: { error: { message: 'study unavailable' } } }, config: credentials });
  const result = await executeExperimentRead('ads_experiment_list_tests', {}, credentials, { get });
  expect(result).toMatchObject({ success: false, error: 'study unavailable', code: status });
  expect(JSON.stringify(result)).not.toContain(credentials.accessToken);
});

it('strips signed paging links from empty pixel results', async () => {
  const get = jest.fn().mockResolvedValue({ data: { data: [], paging: { next: credentials.accessToken } } });
  const result = await executeSignalsRead('ads_get_datasets', {}, credentials, { get });
  expect(result).toMatchObject({ data: [] });
  expect(JSON.stringify(result)).not.toContain(credentials.accessToken);
});

it.each(['ads_experiment_abtest_get_test', 'ads_experiment_lift_get_test'])('rejects invalid study IDs before Graph: %s', async name => {
  const get = jest.fn();
  await expect(executeExperimentRead(name, { study_id: 'bad' }, credentials, { get })).rejects.toThrow(/study_id/);
  expect(get).not.toHaveBeenCalled();
});

it.each([
  ['ads_experiment_abtest_get_test', 'SPLIT_TEST'],
  ['ads_experiment_lift_get_test', 'LIFT'],
])('checks membership across pages before returning details for %s', async (name, type) => {
  const study = { id: '42', type, name: 'Owned study' };
  const get = jest.fn()
    .mockResolvedValueOnce({ data: { data: [], paging: { next: 'private', cursors: { after: 'cursor' } } } })
    .mockResolvedValueOnce({ data: { data: [{ id: '42' }] } })
    .mockResolvedValueOnce({ data: study });
  await expect(executeExperimentRead(name, { study_id: '42' }, credentials, { get })).resolves.toMatchObject(study);
  expect(get.mock.calls[1][1].params.after).toBe('cursor');
  expect(get.mock.calls[2][0]).toMatch(/\/42$/);
  expect(get.mock.calls[2][1].params.fields.split(',')).toEqual(expect.arrayContaining(Object.keys(study)));
});

it.each([
  ['ads_experiment_abtest_get_test', 'SPLIT_TEST'],
  ['ads_experiment_lift_get_test', 'LIFT'],
] as const)('preserves the study schedule for %s after ownership verification', async (tool, type) => {
  const study = { id: '42', type, start_time: '2026-12-01T00:00:00+0000', end_time: '2026-12-15T00:00:00+0000' };
  const get = jest.fn().mockResolvedValueOnce({ data: { data: [{ id: '42' }] } }).mockResolvedValueOnce({ data: study });
  const result = await executeExperimentRead(tool, { study_id: '42' }, credentials, { get });
  expect(result).toEqual(study);
  // A schedule alone cannot establish whether Meta actually activated the study.
  expect(result).not.toHaveProperty('status');
  expect(get.mock.calls[1][0]).toMatch(/\/42$/);
  expect(get.mock.calls[1][1].params.fields.split(',')).toEqual(expect.arrayContaining(['start_time', 'end_time']));
});

it('never fetches details for a study outside the account', async () => {
  const get = jest.fn().mockResolvedValue({ data: { data: [{ id: '43' }] } });
  await expect(executeExperimentRead('ads_experiment_lift_get_test', { study_id: '42' }, credentials, { get }))
    .rejects.toThrow(/not in the selected ad account/);
  expect(get).toHaveBeenCalledTimes(1);
});

it('lists split and lift studies on the selected account with the requested cursor', async () => {
  const data = [{ id: '42', type: 'SPLIT_TEST' }, { id: '43', type: 'LIFT' }];
  const get = jest.fn().mockResolvedValue({ data: { data } });
  const args = { limit: 2, after: 'page-one' };
  await expect(executeExperimentRead('ads_experiment_list_tests', args, credentials, { get }))
    .resolves.toEqual({ data });
  expect(get.mock.calls[0][0]).toMatch(/\/act_123\/ad_studies$/);
  expect(get.mock.calls[0][1].params).toMatchObject(args);
});

it('stops on a repeated cursor without requesting unverified study details', async () => {
  const get = jest.fn().mockResolvedValue({ data: {
    data: [], paging: { next: 'private', cursors: { after: 'same' } },
  } });
  await expect(executeExperimentRead('ads_experiment_abtest_get_test', { study_id: '42' }, credentials, { get }))
    .rejects.toThrow(/not in the selected ad account/);
  expect(get).toHaveBeenCalledTimes(2);
  for (const [url] of get.mock.calls) expect(url).toMatch(/\/act_123\/ad_studies$/);
});
