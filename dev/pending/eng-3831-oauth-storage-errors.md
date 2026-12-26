## ENG-3831: a database error during the MCP sign-in is a server error (2026-12-26)

- A refresh token that is sent twice within 60 seconds gets new tokens. If saving them failed, the error was swallowed and the whole sign-in was revoked. Now the call fails with a 500 and the client can try again.
- In `replayGraceSuccessor` (`backend/src/mcp/oauth/oauthService.ts`), `null` means "revoke this sign-in". Never return it for a storage error.
- `POST /oauth/register` answered a database error with a 400 and the AWS message. It now goes to the app's error handler.
