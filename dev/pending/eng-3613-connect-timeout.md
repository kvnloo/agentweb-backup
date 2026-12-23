## ENG-3613: outgoing calls get 2 s per address to connect, not 250 ms (2026-12-23)

- Node gives each address of an IPv4 + IPv6 host 250 ms to connect. Our servers have no IPv6 route, so a short stall failed calls to hosts that were up. `allowSlowConnects()` in `backend/src/server.ts` sets 2 s for the whole process.
- A Google Ads report that fails with an empty message now names the code (`ETIMEDOUT`), not "Unknown error". Google Ads writes are unchanged.
