## ENG-3661: Pixel, conversion and activity log reads record why Meta gave no answer (2026-12-24)

When Meta dropped or refused the connection on these six Zoma reads, the failed-call row said `upstream_5xx` or `upstream_rejected`. It now says `network_error`, like the other Meta reads. An answer that stops halfway is `invalid_output` without a 200 status, and the caller is told that Meta's answer could not be read. The A/B test and lift study reads get the same for a cut-off answer.
