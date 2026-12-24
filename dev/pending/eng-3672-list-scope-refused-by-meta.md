## ENG-3672: a refused owner lookup is not a temporary failure (2026-12-24)

`assertNodeInAccount` in `metaService.ts` reads who owns a campaign or ad set before it lists anything in it. It answered "please retry" for every failed lookup, also when Meta had given a final answer (unknown ID, expired login, missing permission). Those now go up with Meta's message and code. Nothing is listed in either case. The Meta SDK puts Meta's error code on `error.response.code`; `metaGraphCode` does not read that place, so pass `error.response` as `structuredError`.
