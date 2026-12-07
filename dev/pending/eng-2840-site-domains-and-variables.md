## ENG-2840: custom domains stay with their account, and a site settings save writes only what changed (2026-12-07)

**Custom domains.** `addCustomDomain` refuses a host whose registrable domain already has an `AW-CustomDomains` record of an
account outside the caller's organization (the portal route and the reachability job both pass through it).

- "Registrable domain" is `tldts` with private suffixes, so two owners under `github.io` or `co.uk` stay separate.
- A record of any status counts, so whoever adds a name first holds the domain, DNS proven or not. Two separate accounts that
  share one domain on purpose, or one person's old and new account, need support.
- Not counted: a record on the project being added to (a colleague who connected it may have left), and a row the
  reachability job claimed but never confirmed (`unconfirmed`).
- A bare suffix (`co.uk`, `github.io`) is refused. Two adds at the same instant can both pass.
- The lookup reads the whole table (no index by domain). Move it to an index if the table grows large.
- Adding again a host the caller already has on that project is always allowed.
- Not covered: a domain attached in Vercel with no record, and page records with no domain record. A record stays with the
  account that added it when its page is transferred or that person leaves, so it can still add names under that domain.

**Site integrations save** (`saveIntegrationsForPage`).

- A variable sent back as listed is left alone, so a save no longer deletes and recreates every variable or widens its
  targets. It still redeploys, so saving again retries a redeployment that failed.
- A reCAPTCHA key to be written must be letters, numbers, `-`, `_`; otherwise 400 and nothing is written.
- The landing page router and service, and the domain routes that call Vercel, log an error's stack, code and the
  provider's explanation (`utils/errorForLog`): a request error object carries its headers and body.
- Not changed: renaming a variable's key in the screen still leaves the old key in place.
