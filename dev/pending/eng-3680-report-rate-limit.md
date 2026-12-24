## ENG-3680: a report that Meta rate limits says when to retry (2026-12-24)

`utils/metaToolkitBackoff.ts` treats every request that isn't a GET as a change: it isn't retried, and its rate limit
answer warns that the write may have executed. Meta starts an insights report with `POST /<id>/insights`, which changes
nothing, so that one path now counts as a read. It is sent again only when Meta refuses it for a rate limit, not when an
accepted start comes with high usage. A new Meta read that uses POST needs the same exception.

`zoma_ads_report` used plain `fetch`, which the backoff can't see. It now goes through `toolkitMetaFetch` with
`onlyRefusals`: the backoff also fires on a good answer when Meta's usage header is at 90% or more, and a finished
report would be thrown away for it. Outside a tool call (weekly email) `toolkitMetaFetch` is a plain fetch.

The wait before the second try is now at most 20 seconds for every Meta read, not 30. A client that gave up at 30
seconds never saw the answer, and calling again sent Meta two more requests.
