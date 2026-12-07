## ENG-2840: custom domains stay with their account, and a site settings save writes only what changed (2026-12-07)

**Custom domains.** `addCustomDomain` refuses a host whose registrable domain already has an `AW-CustomDomains` record of an
account outside the caller's organization (the portal route and the reachability job both pass through it).

- "Registrable domain" is `tldts` with private suffixes, so two owners under `github.io` or `co.uk` stay separate.
- A record of any status counts. Two separate accounts that share one domain on purpose now need support.
- The lookup reads the whole table (no index by domain). Move it to an index if the table grows large.
- Not covered: a domain attached in Vercel with no record, and page records with no domain record.

**Site integrations save** (`saveIntegrationsForPage`).

- A variable sent back as listed is left alone, so a save no longer deletes and recreates every variable or widens its
  targets. A save that changes nothing no longer redeploys.
- A reCAPTCHA key to be written must be letters, numbers, `-`, `_`; otherwise 400 and nothing is written.
- Errors from these handlers, and from the domain routes, are logged as message and error code: a request error object
  carries its headers and body.
- Not changed: renaming a variable's key in the screen still leaves the old key in place.
