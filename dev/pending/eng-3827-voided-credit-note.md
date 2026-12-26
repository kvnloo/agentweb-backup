## ENG-3827: a voided credit note no longer takes referral commission back (2026-12-26)

- Stripe repeats `credit_note.created` with the note's old state. If the note was voided in between, the repeat took the referrer's commission back for good. `onCreditNoteCreated` in `zomaReferralWebhook.ts` now reads the note's current state from Stripe first.
- One more Stripe read per credit note on a Zoma invoice. If it fails, the webhook answers 5xx and Stripe sends the event again. The referral program is off (`ZOMA_REFERRAL_ENABLED`).
