## ENG-3401: mailbox reply check follow-ups (2026-12-17)
- The "this mailbox just failed" memory is per owner, provider and mailbox, written after an enrollment's loop; a mailbox that times out is not read again for that enrollment's other sends.
- A lead's reply is no longer read as out-of-office because of the words in OUR subject: only the text the sender put around our subject is judged, and only when our subject contains such words. A subject without them is classified whole.
- `addressOf` reads the last `<address>` (not `<mailto:...>` or a name) and strips a trailing comment; the 5.4.1 recipient-rejected pattern and the notice text are bounded (a lead writes both), so long white space runs cost linear time.
- The Gmail new-thread search accepts an apostrophe in the lead's address.
- Known and left: a permanent failure that looks like an outage waits with no visible reason; the in-flight cutoff date; the same-domain rule on company domains; a lead whose own address is `postmaster@...`.
