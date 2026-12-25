## ENG-3741: a Meta video creative without a button is refused (2026-12-25)

`metaService.createAdCreative` puts a single video's `link_url` only inside `call_to_action`, so without `call_to_action_type` the creative was sent to Meta without its link. Zoma's AD_CREATIVE CREATE and BULK_CREATE now refuse that and ask for `call_to_action_type`, before any upload. The check is in `refuseUnappliedCreativeSettings` (`metaToolkitCreatives.ts`). Emma calls `metaService` directly and is unchanged.
