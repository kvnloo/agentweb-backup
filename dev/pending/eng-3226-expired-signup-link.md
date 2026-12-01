## ENG-3226: An expired Zoma sign-up link says to restart from the app (2026-12-01)

- A Zoma sign-up link (the signed `mcp_signup_intent` that `/oauth/authorize` mints) lives one hour.
  Found live on prod in the Databricks fresh-consumer test: a sign-up submitted 72 minutes after the
  link was minted got `invalid_signup_intent` with "Please try again later." Retrying cannot work,
  because the page keeps the same expired link; the person has to restart the connection from the
  app (Databricks, Claude, ChatGPT...), which mints a new one.
- `register` now refuses an expired or invalid intent first, with "This sign-up link has expired.
  Go back to the app you were connecting and start the connection again." The check moved above the
  company-email check, so a personal email with an expired link no longer gets "Please use a company
  email address", and above the existing-user lookup. Same code (`invalid_signup_intent`), same 400,
  same `zomaAdmissionEnabled()` gate: with admission off nothing changes.
- The intent is now read once at the top of `register`, and every later check reuses that result.
  Moving the refusal above the user lookup had opened a race (found by independent review, reproduced
  in jest): an intent valid at the first checks that expired during the lookup made the admission
  check see "not a Zoma sign-up", so a personal-email sign-up with seats full got an account (201)
  instead of the waitlist (202). Reading once closes that; a jest case expires the link inside the lookup.
- An existing user with an expired link is now told to restart from the app, then gets "User already
  exists" on the fresh link (before, they got "User already exists" straight away).
- Not changed: the Google path. An expired intent in Google's `state` still parses as a non-Zoma
  signup (`parseGoogleOAuthState`), so a personal Google account gets the company-email refusal.
