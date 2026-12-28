## ENG-3824: the industry benchmark says when the ads could not be read (2026-12-26)

- Without a named industry, `zoma_industry_benchmark` works it out from the website the ads link to. A failed read of the ads was reported as "no ad destination website found", and a failed model call as if the website had been checked. Both now say what failed.
- `classifyIndustryWithLlm` throws when the call fails; `classifyFromAdDestinations` catches it, so the scheduled report still gets no industry instead of an error.
- When the ads could not be read, one log line gives the reason (HTTP status and Meta error code, or the kind of failure), never the access token. Before, such a failure left no trace.
