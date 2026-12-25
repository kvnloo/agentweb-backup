## ENG-3734: a Meta audience call refuses a setting it doesn't use (2026-12-25)

`zoma_audiences_write` CREATE ignored a `source` or `params` setting it doesn't know. A website source with `event: "Purchase"` (it is `event_name` there) was previewed as "any page visit". Each source type now lists its `settings` in `metaToolkitAudienceSources.ts`, and each action its arguments in `ACTION_ARGS`; anything else is refused and named. A new setting goes in the list and in `build`. `params` and `source` sent as JSON text are read instead of dropped.
