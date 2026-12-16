## ENG-3401: send gate follow-ups from the last reviews (2026-12-17)
- The "held" answers name their boundary: leads enrolled before the gate date (`OUTREACH_GATE_FROM`, default 2026-12-17T00:00Z), or that came in by a form or webhook, are not held. `held` counts only the leads a call really enrolled (`bulkEnroll` now returns `enrolledLeadIds`) and only those with an email address.
- An unattended (scheduled) run that gets the "needs the user's yes" refusal is told there is nobody to ask and not to retry.
- Held enrollments are re-looked-at after 6 hours plus up to 2 hours of random jitter (daily plus jitter after two weeks), so a bulk enrol does not wake all its leads in the same tick.
- Variation selectors, tag characters and every other default-ignorable Unicode character in a recipient's domain are treated as a look-alike: the send is refused, not looked up as written.
- Known and left: an address with an apostrophe (`o'brien@x.com`) is also looked up as its tail (`brien@x.com`), because an apostrophe can be quoting; a refusal naming the other address is the price. Held enrollments with `onLinkedInReply` still poll LinkedIn on every look. Group email is not gated.
