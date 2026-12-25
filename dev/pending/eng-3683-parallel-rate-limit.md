## ENG-3683: Meta reads that are rate limited together share one wait (2026-12-24)

`get_meta_ads_metrics` sends about nine reads at once. The backoff in `utils/metaToolkitBackoff.ts` retried only the
first limited read, failed the others, and cleared the limit after the wait, so the call failed with the reason `api`
even when Meta answered again. Reads that are limited, or start, during the wait now wait for the same timer. There is
still one wait per tool call, so a read that is limited later is not tried again.
