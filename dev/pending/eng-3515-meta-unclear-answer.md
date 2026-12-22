## ENG-3515: a Meta timeout or 5xx on an audience write or a copy is unconfirmed, not failed (2026-12-22)

Zoma audience writes and COPY reported a timeout, 5xx or 408 from Meta as a definite failure, so a retry could
leave two audiences or two copies. They now return `UNCONFIRMED` and say what to check first. Clear refusals are
unchanged. The rule for "no clear answer" is now one helper, `isMetaOutcomeUnknown`, instead of three copies.
