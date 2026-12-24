## ENG-3698: a Meta report takes its lists as text too (2026-12-24)

`call_meta_ads_insights_api` accepts `fields`, `breakdowns` and `action_breakdowns` as `"age,gender"` or `'["age"]'`. A breakdown
that is neither a list nor text is refused; before, an object was dropped and the report came back without the split.
Emma's argument check (`validateAndRepairToolArgs`) turns the text into a list too, because it refused text before the handler ran.
