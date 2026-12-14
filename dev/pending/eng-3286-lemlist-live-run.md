## ENG-3286: what a live Lemlist run showed (2026-12-14)

- With a campaign's "add an unsubscribe link" setting on, Lemlist writes `<a href="{{unsubscribeUrl}}">` into every step. It is Lemlist's variable: not reported as missing.
- With auto-launch off (`automation.autoReview: false`, the default), a contact added by API to a running campaign waits in Lemlist until someone launches it. The approval card says so.
- A contact refused as already in another campaign (409) is recorded as held by Lemlist (`system.lemlistElsewhere`, signed): AgentWeb's own senders skip it. It is not a push marker.
