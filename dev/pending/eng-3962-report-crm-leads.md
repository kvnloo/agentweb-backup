## ENG-3962: whose CRM leads the Zoma measurement report shows (2026-12-28)

`metaMetricsSnapshotCron` saves an ad account's daily rows under one user, the one who connected it
first. Reading them by the asking user finds nothing for everyone else on that ad account. The report
now reads the account's own day rows, takes the owner from them, and counts them only when the asking
user is that owner or may read the owner's CRM (`getReadableOrgMemberIds`). Other readers of
`getSnapshotsByUserDateRange` still look up by the asking user.
