## ENG-3706: a Meta answer Zoma can't use leaves a failed-call row (2026-12-25)

A `MetaToolkitRefusal` only leaves a failed-call row when it is given a `failure`. The refusals for "Meta answered, but
without a list" had none, so boost, event source, catalog diagnostics, dynamic ads health and `zoma_ads_report` calls
that ended there were never recorded. They now pass `UNUSABLE_ANSWER` (`invalid_output`). `requireMetaRows` does it for
every caller, so a new read gets it for free.

`metaFailureReason` called an HTTP 200 without a Meta error `upstream_rejected`. It is now `invalid_output`. Only the
response status counts for this: a failed result's own `code` can be Meta's error 200, which means no permission.

The boost tool's reads also dropped the reason when Meta refused or never answered.
