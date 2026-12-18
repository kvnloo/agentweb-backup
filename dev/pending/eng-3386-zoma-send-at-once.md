## ENG-3386: Zoma sign-up tracking: send at once, stay in test mode (2026-12-14)

- A Zoma sign-up record is sent to C-Suite as soon as it is written, not on the kit's hourly timer, so a deploy that replaces the server cannot lose it while it waits (`backend/src/aim-signup.mjs`). A send that fails stays in the server's local log for the hourly retry, and a deploy still drops that.
- `stay_test: true` in `backend/src/aim.config.json`: C-Suite cannot switch tracking to live from their side. Going live needs that line removed and `mode: live`.
