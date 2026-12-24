## ENG-3691: a Meta list by campaign or ad set keeps the reason of a failed lookup (2026-12-24)

`assertNodeInAccount` in `services/metaService.ts` answers "please retry" when Meta can't be asked who owns the ID. That
new error dropped Meta's own, so the failed-call row had no reason. `errorWithReadReason` (`utils/metaErrorDetail.ts`)
keeps it under the `META_READ_REFUSAL` symbol, which never reaches the caller. Use it when a Meta read error is replaced
by our own text.
