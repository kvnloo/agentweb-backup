## ENG-3770: the sign-in routes answer when a database call fails (2026-12-26)

- `GET /oauth/authorize` and `POST /oauth/authorize/decision` (`backend/src/mcp/oauth/oauthRoutes.ts`) are async, and
  Express 4 doesn't pass on their errors. One failed DynamoDB call left the browser waiting without an answer. Both now
  go through `answerFailures`, so the app's error handler answers 500.
- `getClient` treats a client ID over 200 characters as unknown. DynamoDB fails a read for a key over 2,048 bytes.
- The same pattern is still in other route files (Smartlead, lemlist, Twilio voice, some admin routes).
