/** ENG-3575: a paid plan label is matched to a tier in any case, and unreadable settings throw so Stripe retries. */
const mockGetSetting = jest.fn();
jest.mock('../services/settingsService', () => ({
  __esModule: true,
  settingsService: { getSetting: (...a: any[]) => mockGetSetting(...a) },
}));

import { findTierNameForLabel, resetLastKnownSubscriptionTypes } from '../services/subscriptionService';

const tiers = (...names: string[]) => ({ settingValue: JSON.stringify(names.map((name) => ({ name }))) });

beforeEach(() => {
  resetLastKnownSubscriptionTypes();
  mockGetSetting.mockReset();
});

it.each(['Max', 'max', ' MAX '])('maps %p to the defined name', async (label) => {
  mockGetSetting.mockResolvedValue(tiers('Pro', 'Max'));
  await expect(findTierNameForLabel(label)).resolves.toBe('Max');
});

it('prefers an exact match over one that differs in case', async () => {
  mockGetSetting.mockResolvedValue(tiers('MAX', 'Max'));
  await expect(findTierNameForLabel('Max')).resolves.toBe('Max');
});

it('returns null for an undefined tier, and when no tiers are set', async () => {
  mockGetSetting.mockResolvedValueOnce(tiers('Pro')).mockResolvedValueOnce(null);
  await expect(findTierNameForLabel('Max')).resolves.toBeNull();
  await expect(findTierNameForLabel('Max')).resolves.toBeNull();
});

it.each(['{ Max tier: broken', '{"name":"Max"}'])('throws on malformed settings %p without quoting them', async (settingValue) => {
  mockGetSetting.mockResolvedValue({ settingValue });
  await expect(findTierNameForLabel('Max')).rejects.toThrow(/^subscription_types is not a valid list of tiers$/);
});

it('throws when the settings read fails', async () => {
  mockGetSetting.mockRejectedValue(new Error('dynamo down'));
  await expect(findTierNameForLabel('Max')).rejects.toThrow('dynamo down');
});
