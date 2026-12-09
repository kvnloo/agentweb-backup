## Lemlist integration MVP: native Lemlist connection, push, events and stop-on-reply (2026-12-09)

Native Lemlist integration modelled on the Smartlead one (ENG-673), for KeenSight (campaigns + 7 mailboxes already in Lemlist). Ships dark.

**Switches (both off unless exactly `true`):**
- `LEMLIST_INTEGRATION_ENABLED`: the whole integration. Off: `/api/oauth/lemlist/*`, `/api/lemlist/*` and `/api/webhooks/lemlist/*` answer 404, Emma and MCP tools refuse, the hourly poll does nothing.
- `LEMLIST_PUSH_ENABLED`: kill switch for adding contacts (checked before a push and before every contact). It does not stop opt-outs, bounces or stop-on-reply.
- Optional `LEMLIST_WEBHOOK_SECRET` (falls back to the JWT secret; rotating that without a dedicated secret breaks every registered Lemlist webhook URL, exactly as for Smartlead). `LEMLIST_API_BASE_URL` only in development/test.

**Storage: no new tables.** The key is a connected account (`platform: 'lemlist'`, id `lemlist-<userId>`, key encrypted in `access_token`, `team_id`, `needs_reconnect`). Per-lead push state is the CRM lead `system.lemlist_<campaignId>` marker (same mechanism as `system.smartlead_<id>`), carrying the connection id that proves an event belongs to the lead.

**Design differences from Smartlead, on purpose:**
- No run table / resumer: a push is synchronous and capped at 100 contacts. The signed preview token names the exact lead ids; idempotency comes from the markers plus Lemlist's own `409 LEAD_ALREADY_IN_CAMPAIGN` (recorded as pushed, `preexisting: true`), so a replayed approval pushes nobody new.
- Webhooks are team wide, one per event type (Lemlist requires a unique URL per webhook): `/api/webhooks/lemlist/<accountId>/<type>/<hmac>`. The token is also registered as Lemlist's `secret`; when the body echoes one it must match.
- Stop-on-reply: a real reply (dripInboundReplyClassifier: auto-replies/OOO excluded; Lemlist's own `outOfOffice` activities ignored; third-party replies ignored) ends the lead in the customer's OTHER Lemlist campaigns (`POST /leads/end/{email}?campaignId=`), falling back to unsubscribe-from-campaign (`DELETE /campaigns/{id}/leads/{leadId}`, never `action=remove`) when Lemlist cannot end it (not launched, plan below Email Pro). It runs for any reply on the connected team, CRM match or not.
- Polling fallback: hourly `GET /activities?version=v2` per type, 2-hour lookback; the activity `_id` is the dedupe key on both paths. Connections are found with one users-table scan per hour (the HubSpot portal lookup does the same).

**Unverified against a live account (verify on KeenSight's before enabling):** the reply text field on `emailsReplied` deliveries (read defensively from `text`/`textBody`/`body`/`message`/`html`; with no text a reply counts unless its subject says out-of-office), the address field on `variableUnsubscribed`, whether `/activities` accepts every subscribed type as a `type` filter (a refused type is logged and skipped), and `GET /leads/{email}` returning every campaign placement.

**Not done in this MVP (follow-ups):** AgentWeb's own senders (drip/group email) do not yet skip a lead pushed to Lemlist (Smartlead's `isPushedToSmartlead`); no withdrawal sweep pushing CRM opt-outs to Lemlist; no portal UI (API + Emma + MCP only); no release-from-Lemlist tool.
