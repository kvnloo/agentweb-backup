## Zoma: feed rule delete retired, Meta refuses it (2026-12-26)

Found in the production test after catalogs opened to customers (#4939). `meta_feed_rule_delete` previewed
fine, but the confirmed `DELETE /{rule id}` always failed: `Accesssing Deprecated Platform API Endpoint -
GraphProductFeedRuleDelete` (code 100, HTTP 400, v25.0). Same answer on two feeds. Meta's support page and its
published API spec (facebook-business-sdk-codegen `ProductFeedRule.json`) still list the call, and no changelog
page we could read mentions the removal, so only a live call shows it.

- The tool is no longer listed, and a client with an old tool list gets a refusal that says why and what works
  (`zomaUnavailableTools.ts`). Zoma lists 80 tools to a signed-out caller, was 81.
- `meta_feed_rule_create` says in its description and its preview that the rule cannot be removed later without
  deleting the whole feed. A rule only acts on its own feed, and deleting the feed works (checked in production).
- The code stays, as for `ads_library_search`: if Meta restores the call, remove the check in
  `zomaUnavailableToolMessage` and the warning.
