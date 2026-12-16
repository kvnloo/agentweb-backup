## Outreach to an address nobody checked is held until the user says yes (2026-12-16)

- 41 cold emails went out from three new Google Workspace domains on 2026-12-15 to leads whose addresses had never been
  validated (enrich.so had been out of credits since 2026-09-16); 27 bounced. Emma then called them "verified" and "Delivered".
  Nothing in the product stopped or even asked.
- What counts as checked: only `customFields.email_validation.status` (`services/emailTrust.ts`). Apollo's own status fields and
  guessed patterns do not count. `deliverable` sends; `undeliverable` is never sent; `risky`, `unknown` or nothing is "unvalidated".
- Emma's `email` tool, the ad-hoc send from a configured sender (`send_email_from_sender`) and the HTTP `POST /api/emma/email` send:
  an undeliverable recipient is refused (409), an unvalidated one needs `acknowledge_unverified: true` (428 with the counts first), and
  a failed lookup refuses (503) rather than sending. A reply inside an existing thread is not gated. The tool text tells the model
  to show the numbers and get the user's yes before setting the flag; the flag itself is still the model's to set (see below).
- A young sending domain (RDAP age under `YOUNG_DOMAIN_DAYS`, default 60, and no warm-up started) adds a warning to the same
  confirmation. Free-mail senders are skipped; a failed RDAP lookup adds no warning.
- Sequences: an enrollment made on or after `OUTREACH_GATE_FROM` (default 2026-12-17T00:00:00Z) is held (checked again every 6 h,
  given up after 14 days with exit reason `manual`, nothing sent) while its lead's address is not `deliverable`, unless the sequence
  has `allowUnvalidated: true` (set through `POST/PUT /api/sequences`). An address found undeliverable is skipped in every case.
  Enrollments made before the gate date run as before.
- Not done: nothing caps how many unverified emails one acknowledgement covers; `acknowledge_unverified` can be set by the model
  itself; until enrich.so is topped up and the list validated every cold send to an unvalidated lead asks first.
