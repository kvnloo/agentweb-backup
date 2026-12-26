## ENG-3850: a new API key works as soon as it is returned (2026-12-26)

- The first call with a brand-new `aw_` key was sometimes answered 401 "Invalid API key" (4 times on 2026-12-26, all our own scripts). Most likely `KeyHashIndex`, which `validateKey` reads, was not updated yet.
- `generateKey` now waits until the index shows the key, at most about 2 seconds. If the index stays behind or can't be read, the key is returned as before. Checking a key is unchanged.
