## ENG-3286: what a live Lemlist run showed (2026-12-14)

- With a campaign's "add an unsubscribe link" setting on, Lemlist writes `<a href="{{unsubscribeUrl}}">` into every step. It is Lemlist's variable: not reported as missing.
- With auto-launch off (`automation.autoReview: false`, the default), a contact added by API to a running campaign waits in Lemlist until someone launches it. The approval card says so.
- A contact refused as already in another campaign (409) is recorded as held by Lemlist (`system.lemlistElsewhere`, signed): AgentWeb's own senders skip it. It is not a push marker.
- The approval covers the auto-launch setting: the push digest and the token carry it, and start refuses if it moved. An unread setting is "unknown", never "already sending".
- Contacts held by another campaign are placed at the end of the cohort, so they are retried without keeping new contacts out of it.
