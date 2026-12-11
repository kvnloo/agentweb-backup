/**
 * The YouTube preview is Google's check-only mode: GoogleAdsService.batchMutate must put `validateOnly: true` in the HTTP
 * body when (and only when) it is asked to. If that stopped being sent, every preview would create the campaign for real.
 * Mock-only: axios is replaced, nothing leaves the machine.
 */
const mockAxiosPost = jest.fn();
jest.mock('axios', () => ({ post: (...args: any[]) => mockAxiosPost(...args), get: jest.fn() }));
jest.mock('../utils/secretsManager', () => ({
  getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'c', clientSecret: 's', developerToken: 'dev-token' }),
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ updateAccountTokens: jest.fn(), getAccountsWithOwnerIncludingOrgShared: jest.fn() }));

import { GoogleAdsService } from '../services/googleAdsService';

const ops = [{ campaignBudgetOperation: { create: { name: 'b' } } }];
const bodyOfLastPost = () => mockAxiosPost.mock.calls[mockAxiosPost.mock.calls.length - 1][1];

describe('batchMutate and validateOnly', () => {
  let service: GoogleAdsService;
  beforeEach(() => {
    mockAxiosPost.mockResolvedValue({ data: {} });
    service = new GoogleAdsService();
  });

  it('sends validateOnly: true in the request body when asked, to the googleAds:mutate endpoint', async () => {
    await service.batchMutate('1234567890', 'tok', ops, '1234567890', { validateOnly: true });
    expect(mockAxiosPost.mock.calls[0][0]).toMatch(/\/customers\/1234567890\/googleAds:mutate$/);
    expect(bodyOfLastPost()).toEqual({ mutateOperations: ops, validateOnly: true });
  });

  it('never sends it for false or when no option is given: a real mutate stays a real mutate', async () => {
    await service.batchMutate('1234567890', 'tok', ops, '1234567890', { validateOnly: false });
    expect(bodyOfLastPost()).toEqual({ mutateOperations: ops });
    await service.batchMutate('1234567890', 'tok', ops, '1234567890');
    expect(bodyOfLastPost()).toEqual({ mutateOperations: ops });
    await service.batchMutate('1234567890', 'tok', ops, '1234567890', { validateOnly: 'true' as unknown as boolean });
    expect(bodyOfLastPost()).toEqual({ mutateOperations: ops });
  });
});
