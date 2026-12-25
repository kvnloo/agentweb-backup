## ENG-3745: a Meta change that worked is not called rate limited because usage is high (2026-12-25)

The backoff in `utils/metaToolkitBackoff.ts` also acts on a good answer when Meta's usage header is at 90% or more. For a
change this threw away Meta's answer: the campaign or creative existed, its ID was lost, the check after it did not run, and
the agent read "rate limited, may have executed". A refusal for another reason was called a rate limit too. Once a change
was sent, only a real rate limit refusal (its error codes or HTTP 429) counts now. High usage on the reads before a change
still stops it, and calls that only read still wait and try once more. When Meta accepted a change and then limits the read
after it, the tool's own answer (UNCONFIRMED, with the ID) is returned instead of the general rate limit text.
