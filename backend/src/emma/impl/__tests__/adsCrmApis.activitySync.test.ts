/** Emma's call_hubspot_api ACTIVITY_SYNC GET_STATUS: read-only, answered without resolving a HubSpot connection; any other action is refused. */
const mockView = jest.fn();
jest.mock('../../../services/hubspotActivitySync', () => ({ getHubSpotActivityView: (...a: unknown[]) => mockView(...a) }));
const mockCreate = jest.fn();
jest.mock('../../../services/hubspotService', () => ({ ...jest.requireActual('../../../services/hubspotService'), HubSpotService: { create: (...a: unknown[]) => mockCreate(...a), fromToken: jest.fn() } }));

import { handleHubspotApi } from '../adsCrmApis';

beforeEach(() => { mockView.mockReset(); mockCreate.mockReset(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it('GET_STATUS returns the caller\'s own view and never touches the HubSpot connection', async () => {
  mockView.mockResolvedValue({ enabled: true, last_failure_code: null });
  expect(await handleHubspotApi('u1', { entity_type: 'activity_sync', action: 'get_status' })).toEqual({ success: true, entity_type: 'ACTIVITY_SYNC', enabled: true, last_failure_code: null });
  expect(mockView).toHaveBeenCalledWith('u1');
  expect(mockCreate).not.toHaveBeenCalled();
});

it('there is no write action', async () => {
  expect(await handleHubspotApi('u1', { entity_type: 'ACTIVITY_SYNC', action: 'ENABLE' })).toEqual({ success: false, error: expect.stringContaining('GET_STATUS') });
  expect(mockView).not.toHaveBeenCalled();
});

it('a read failure is a plain error, not a crash', async () => {
  mockView.mockRejectedValue(new Error('down'));
  expect(await handleHubspotApi('u1', { entity_type: 'ACTIVITY_SYNC', action: 'GET_STATUS' })).toMatchObject({ success: false });
});
