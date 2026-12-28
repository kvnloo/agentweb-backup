## ENG-3790: Zoma no longer asks Meta for two fields that do not exist (2026-12-26)

Meta refuses a whole read (`#100`) when one requested field doesn't exist on the returned object. `ads_get_ig_accounts` asked for `profile_pic`, which `IGUser` doesn't have. The catalog diagnostics read asked for `call_to_action` on the group, but Meta has it on the single entries inside `diagnostics`; `meta_get_catalog_diagnostics`, `meta_get_dynamic_ads_health` and `meta_event_source_get_recommendations` use that read. Both fields are gone from the request. A test compares the fields with Meta's SDK.
