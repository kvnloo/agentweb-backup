## ENG-3614: MCP sign-ins last while they are used (2026-12-23)

- `backend/src/mcp/oauth/oauthService.ts`: a sign-in (token family) used to end 30 days after it was made, however often it was used. Now each refresh moves the family's end to 30 days from that refresh, with a limit of one year from sign-in. The end date is on the root record and moves in the same transaction as the token rotation.
- A used refresh token sent again after the 60-second grace still revokes the family, now also when that token's own end date has passed.
- No migration: families that are still valid get the new rule at their next refresh. Ended ones need a new sign-in.
