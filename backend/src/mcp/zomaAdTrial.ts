import { onZomaTrialPaid, zomaAdEventsEnabled } from '../services/zomaAdEvents';
import { recordZomaStripeAttribution, getZomaBillingConfig, zomaStripeAttributionLookups } from './zomaBilling';

/** The paid trial fee of a ZOMA plan, as a StartTrial event. Call only with a verified Stripe event. Never throws. */
export async function recordZomaAdTrial(event: Parameters<typeof recordZomaStripeAttribution>[0]): Promise<void> {
  if (!zomaAdEventsEnabled() || event.type !== 'payment_intent.succeeded') return;
  try {
    await recordZomaStripeAttribution(event, {
      ...zomaStripeAttributionLookups,
      paid: async ({ accountId, amount, currency, livemode }) => {
        if (livemode && currency === 'usd' && amount === getZomaBillingConfig().trialFeeCents) await onZomaTrialPaid(accountId, amount);
      },
    });
  } catch (error) {
    console.warn('[zoma-ad-events] trial not recorded:', error instanceof Error ? error.name : 'UnknownError');
  }
}
