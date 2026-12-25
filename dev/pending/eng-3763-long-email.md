## ENG-3763: a very long email address no longer holds up the server (2026-12-25)

The usual email pattern takes seconds on an address of 80,000 characters, and Node does nothing else meanwhile. `isValidEmail` in `routes/leadMagnet.ts` (public, no login) and `normalizeEmail` in `mcp/metaToolkitAudienceSources.ts` now check for 254 characters first. Up to 254 characters nothing changes. The lead-magnet call also answers 400 for an address that is not text.
