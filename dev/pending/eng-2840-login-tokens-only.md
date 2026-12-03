## ENG-2840: only a login token opens a session (2026-12-03)

`JWT_SECRET` signs logins and also other things: the `state` of account-connect links and one-purpose links. The login verifiers (HTTP
middleware and the socket handlers) now go through `utils/loginToken.ts`, which refuses a token that claims `nonce` or `purpose`, or that
names no `userId`. Login, delegated, self-call and agent-engine tokens claim neither, so no one is signed out.

Rules:
- Verify a login with `verifyLoginToken`, never with `jwt.verify` and the login secret.
- Anything else signed with the login secret must claim `nonce` or `purpose`. A key of its own is better still (`subscriberTokens.ts`,
  `zomaSetupLinks.ts`).
- `security.loginToken.test.ts` lists every `jwt.sign` and `jwt.verify` call; a new one has to be put in the right list.
