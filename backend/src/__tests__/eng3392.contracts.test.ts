import { executeSignalsRead } from '../mcp/metaToolkitSignals';
import { executeExperimentRead } from '../mcp/metaToolkitExperiments';

const credentials = { accountId: '123', accessToken: 'fixture-only' };

it.each([403, 429, 503])('does not return transport credentials on signals error %i', async status => {
  const get = jest.fn().mockRejectedValue({ response: { status, data: { error: { message: 'unavailable' } } }, config: credentials });
  const result = await executeSignalsRead('ads_get_datasets', {}, credentials, { get });
  expect(result).toMatchObject({ success: false, error: 'unavailable' });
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
])('checks membership across pages before returning status for %s', async (name, type) => {
  const study = { id: '42', type, status: 'ACTIVE' };
  const get = jest.fn()
    .mockResolvedValueOnce({ data: { data: [], paging: { next: 'private', cursors: { after: 'cursor' } } } })
    .mockResolvedValueOnce({ data: { data: [{ id: '42' }] } })
    .mockResolvedValueOnce({ data: study });
  await expect(executeExperimentRead(name, { study_id: '42' }, credentials, { get })).resolves.toMatchObject(study);
  expect(get.mock.calls[1][1].params.after).toBe('cursor');
  expect(get.mock.calls[2][0]).toMatch(/\/42$/);
});

it('never fetches details for a study outside the account', async () => {
  const get = jest.fn().mockResolvedValue({ data: { data: [{ id: '43' }] } });
  await expect(executeExperimentRead('ads_experiment_lift_get_test', { study_id: '42' }, credentials, { get }))
    .rejects.toThrow(/not in the selected ad account/);
  expect(get).toHaveBeenCalledTimes(1);
});
