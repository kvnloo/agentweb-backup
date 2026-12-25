## ENG-3764: an A/B test or lift study without a start time can be confirmed (2026-12-25)

`ads_experiment_abtest_create_test` and `ads_experiment_lift_create_test` start 24 hours from now when `start_time` is left out. That default was counted again on the confirm. The start time is part of what the `preview_token` is tied to, so every confirm after the preview's own second got `PREVIEW_MISMATCH`.

- The confirm now counts the default from the time of the preview, which the token carries (`previewedAt` in `zomaWriteGuard.ts`). The study starts when the preview said it would.
- A token with an altered time still doesn't match its signature.
- A new time-based default in any previewed Zoma tool should use `previewedAt`, or stay out of the fingerprint as the X Ads line item dates do.
