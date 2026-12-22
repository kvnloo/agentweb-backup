## ENG-3509: merge-evidence waits 60 minutes for Opslane, not 30 (2026-12-22)

`merge-evidence.sh` treated an Opslane run as hung after 30 minutes and could say PASS before Opslane posted
its findings (#4669). Healthy runs take up to 39 minutes, so the default of
`MERGE_EVIDENCE_OPSLANE_STALE_MINUTES` is now 60. A PR whose Opslane run really is hung waits up to 30 minutes longer.
