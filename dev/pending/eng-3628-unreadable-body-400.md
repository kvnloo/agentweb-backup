## ENG-3628: a request body the server can't read gets 400, 413 or 415, not 500 (2026-12-23)

- The global error handler in `app.ts` treated body-parser errors like crashes: a 500, plus an error alert that could quote the body. Now they get their own status and one log line with the error type. Matched on body-parser's error types, so another error that carries a 4xx status is still a crash. Incoming webhooks (`/webhook`, `/webhooks/`, `/api/slack/events`) keep the 500 and the alert, so a sender resends the event (Opslane run 3525).
