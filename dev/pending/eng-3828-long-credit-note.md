## ENG-3828: a credit note with more than 10 lines takes referral commission back (2026-12-26)

- Stripe sends a credit note with at most 10 lines. A longer one ended as `unsafe: lines_truncated`, so the referrer kept commission on refunded money. `zomaReferralWebhook.ts` now reads the other lines first, as it already did for invoices.
- If that read fails, the webhook answers 5xx and Stripe sends the event again. The referral program is off (`ZOMA_REFERRAL_ENABLED`).
