## ENG-2840: sockets check delegate tokens, and the Stripe callback takes only its own state (2026-12-03)

- A delegate token was checked against the accounts over HTTP only. The socket handshake and the socket chat handler now ask the same
  question (`delegateTokenStillStands` in `middleware/auth.ts`): the delegator is still an admin or an assigned contractor, and nothing has
  revoked the token since.
- The Stripe Connect callback has no session, so its signed state alone names the account. States now claim `integration: 'stripe-connect'`
  and the callback requires it. A connect link opened before this shipped (states live 15 minutes) answers "invalid state"; starting the
  connection again works.

Rule: a callback without a session must require a claim only its own flow signs.
