## ENG-2840: sockets check delegate tokens, and the Stripe and ClickUp callbacks trust only their own state (2026-12-03)

- A delegate token was checked against the accounts over HTTP only. The socket handshake (sandbox delegates included) and the socket chat
  handler now ask the same question (`delegateTokenStanding` in `middleware/auth.ts`): the delegator is still an admin or an assigned
  contractor, nothing has revoked the token since, and it has not expired.
- A socket stays open after its handshake, keeps the customer's room and can hold a voice call. For delegate sockets only
  (`services/delegateSocketGuard.ts`), `live:start` and `live:text` ask again and every open socket is re-checked once a minute; audio
  chunks are not checked. A definite refusal drops the socket and ends its calls. A failed account read is not a refusal: the voice event or
  chat message is refused, the socket stays. So access withdrawn on an open socket can last up to a minute (longer only while reads fail;
  expiry is always enforced). A dropped client does not reconnect by itself.
- A socket's calls are closed by asking the voice service which sessions it owns (`closeLiveSessionsOfSocket`), not from the list kept on the
  socket: with the account check ahead of a start, a superseded start used to drop the newer call from that list, and a failed restart already
  did. A superseded start leaves the list alone and says nothing about a check that failed late.
- The Stripe Connect callback has no session, so its signed state alone names the account. States now claim `integration: 'stripe-connect'`
  and the callback requires it. A connect link opened before this shipped (states live 15 minutes) answers "invalid state"; starting the
  connection again works.
- The ClickUp callback redirected the code to a frontend read from an unverified state. It now reads only a state we signed, and
  `/init` and `/callback` allow only our own frontends (`utils/ownFrontendOrigin.ts`): `CUSTOMER_FRONTEND_URL` and `FRONTEND_URL`,
  `agentweb.pro` and `hireemma.ai` (one subdomain level) over https, loopback, an IP address equal to `BACKEND_URL`'s, and tunnels or private
  networks with the CORS list's developer opt-in. Everything else, `agentwebforms.com` included, goes to the configured portal. A test
  environment whose portal is anywhere else must set one of the two variables to it.

Rules: a callback without a session must require a claim only its own flow signs, and must not take a destination from anything it has not
verified and checked against our own origins. A check made at a socket handshake has to be repeated while the socket stays open.
