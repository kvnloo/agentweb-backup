## ENG-3251: merge-evidence.sh treats Opslane "couldn't verify this commit" as an abstention (2026-12-06)

- Pass 4 abstention allowlist gains a fifth Opslane neutral title, "Opslane couldn't verify this commit" (summary: "This check doesn't block the merge."). It failed the gate on #4343, #4141, #4344.
- Match is still app slug + name + neutral + exact title; failures and other titles still block. To undo, remove the title from OPSLANE_NOOP_TITLES.
