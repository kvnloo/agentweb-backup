## ENG-2840: outside agents publish directly only with the content:publish scope (2026-12-03)

**What was wrong.** Every direct publish by an outside MCP agent was refused as an "unattended scheduled run". The MCP server puts the
connection's transport session id in `context.sessionId`; `refuseUnauthorizedScheduledPublish` (and, over the self-call header, the
publish routes) looks that id up as a chat session, finds none and refuses. It failed closed, but with a misleading message.

**What it does now.** From an external caller, a publish-class call (`isPublishCall`), `revert_landing_page_publish`,
`delete_landing_page`, and `emma_edit_landing_page` with `publish` or `revert_last_publish` go through
`mcp/server/externalPublishGate.ts` instead (`liveAction`): an `aw_` key holding `content:publish` only (OAuth refused), a `[mcp_publish]`
log line (ids only), and a last-moment strongly consistent re-read of the key. Publishes and removals are limited to 10 per account per
rolling hour. The same publish or removal is refused while it runs, and for an hour when we stopped waiting for it during the write (10
minutes when we stopped before it). A social or blog post
(and `emma_edit_landing_page` with `publish`) is also refused for 10 minutes after; a landing publish, session tracking and a removal are
not, because repeating them writes nothing twice. A route that answers `success: false` after the key was re-read still costs its slot.
Rollbacks are not counted. The handler gets no `sessionId`, so no `X-AgentWeb-Session` header travels. Emma, scheduled runs, the Claude
plan route and the internal token are unchanged.

**The key is re-read on both sides of the self-call.** The gate puts the key id on the handler context; `mcpFetch` signs it into the
self-call token (`_opk`, trusted only on `_svc` tokens). `publishRevalidationForForwardedRun` rebuilds the check from it, so the landing
publish, rollback, session tracking and delete routes and the posting adapters read the key again immediately before they write.

**Blog destination.** Emma's in-product blog publish sends a post to AgentWeb's own CMS when that credential is configured, and falls back
to shared Webflow or WordPress credentials. An outside agent's publish uses only the account's own Webflow or WordPress connection.

**Creating over a live page.** A page that is not `deployed` and not mid-build does not count as taken when a page of the same name is
created or duplicated, so the new build wrote over the live version (a page with unpublished changes sits in `draft`, or `failed`). Outside
callers are refused. The page building tools hand the outside flag to `mcpFetch` (`pageBuildCtx`), which signs it into the self-call
token (`_ext`, trusted only on `_svc`). The generate and duplicate routes refuse before writing anything when their own look finds the
page, and `findReusablePageForRoute` refuses again on the read it decides from (a refusal there can follow the lead-list step). Any
non-reused page at that address that has a URL counts, so a new page whose first build failed or was abandoned also refuses a retry under
the same name. Records without a `siteId` count too: only a page known to sit in another repository is ignored, and without a `site_id`
every site of the account is looked at. An outside agent's sub-page never goes to the coding-agent engine (`CODING_AGENT_SUBPAGES`, not
set in production), which merges the whole draft branch into the live one by itself. It does so for the account holder's own builds too,
including changes staged there earlier: settle that before setting the flag. Files in a repository that have no page record are not
detected.

**Direct writes to a live page.** `edit_landing_page_file` committed any content straight to `main` (also the default) for any key or
sign-in. Outside callers must now name `draft/agentweb-preview`; publishing it goes through the gate.

**Also fixed.** A live MCP session was reusable by any credential of the same user, while handlers read the opener's key scopes.
`ownsLocalSession` now requires the same auth method and, for API keys, the same key; others get 404 and reinitialize, and cannot end it
with `DELETE /mcp`. A second OAuth sign-in of the same user still matches. A session that exists only in the shared store (not live on the
instance) is still rehydrated or deleted by user: neither lends scopes, since rehydration uses the current request's.

**Behaviour changes for outside callers.** `revert_landing_page_publish`, the `emma_edit_landing_page` rollback and `delete_landing_page`
were open to default keys and sign-ins; they now need the scope. `edit_landing_page_file` without the draft branch is now refused. No
outside call to any of these was recorded between 2026-09-01 and 2026-12-03. A page cannot be created or duplicated over one that may be
live (see above).

**Not covered.** A `tools:execute` key or a sign-in can still cause posts without this scope or cap through Emma turns (`emma_send_message` and the other
agent-execution tools), through schedules that require a publish tool (a new schedule counts as authorized) and through browser tasks. That
is the agent-execution scope decision noted in `agentExecutionTools.ts` (ENG-2910). Creating pages is unchanged: `generate_landing_page`,
`emma_create_landing_page` (by default a new page under the existing site's address) and `deploy_landing_page`. So are settings that touch a
live site without writing caller content (`set_landing_page_lead_list`, `configure_landing_page_subdomain`). In an org, a member's scoped
key can publish to an account or page shared with the org, and the hourly limit is per member.

**Found, not fixed.** `emma_edit_landing_page` cannot revise: it sends `instructions` where the iterate route requires `message`, and iterate
does not write the draft branch the tool then previews and publishes, so renaming the field alone would report success for nothing.

**Operating it.** Scoped keys are minted through `POST /api/v1/agent/api-keys` (see `backend/docs/skill.md`); the portal key form does not
offer opt-in scopes. The counters are in memory: exact on one instance, per instance if the backend ever scales out.

**Adding a publish tool.** If an outside agent can call it, `liveAction` (or `isPublishCall`) must classify it, or the gate never sees it.
It must call `publishWithdrawnMidFlight(context)` immediately before the write:
that is where the key is re-read, and the limiter's settle rules depend on it. Its route should do the same with
`publishRevalidationForForwardedRun`. `mcp.externalPublishGate.test.ts` fails until a new tool that calls one of the publish, rollback or
delete routes it knows is listed there; it does not see a new route or a tool that publishes in process. A new route that builds a page must
check `isOutsideAgentCall` and pass `outsideCaller`, and a tool that calls it must use `pageBuildCtx`.
