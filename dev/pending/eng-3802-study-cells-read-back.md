## ENG-3802: a new A/B test is confirmed only with its campaigns (2026-12-26)

- The read-back of a new A/B test or lift study compared only the names and percentages of the cells. It now also compares the campaigns, and a mismatch names the cells.
- Meta lists a cell's campaigns as its own list with a default page size, so the read asks for `campaigns.limit(500){id}`.
- A test fake that returns what was sent hides this kind of gap. Meta answers `campaigns: { data: [{ id }] }`, not the list of ids it was given.
