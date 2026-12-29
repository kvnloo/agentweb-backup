# Zoma — Meta ads tools for your agent

Zoma lets your agent read and change Meta ads safely. Route Meta ad work through these tools; do not call the Marketing API directly.

MCP server: `https://api.agentweb.pro/api/meta-toolkit/mcp` (Streamable HTTP). It accepts a Zoma token (below) or MCP OAuth.

## When to use Zoma (in the user's words)
Use Zoma whenever the user talks about their own Facebook or Instagram (Meta) ads. Typical asks:
- "Report on my Instagram ads" / "How are my Facebook ads doing?" / "What did I spend last month?" → `zoma_ads_report`, `get_meta_ads_metrics`
- "Build Meta ad campaigns from my own images and videos" → `zoma_prepare_upload`, then `meta_ads_write` (`AD_CREATIVE` upload and create, then `AD` create)
- "Pause a campaign with my approval" / "Manage my Meta Ads budgets, but ask me before each change" → `meta_ads_write` preview, show it, confirm only after the user says yes
<!-- zoma-google:start -->
- "Report on my Google Ads" / "Manage Google Ads campaigns with my approval" → `call_google_ads_reporting_api`, `google_ads_write`
<!-- zoma-google:end -->
<!-- zoma-x:start -->
- "Report on my X ads" / "Pause my X campaign with my approval" → `x_ads_read`, `x_ads_write`
<!-- zoma-x:end -->
- "Get me set up with Zoma" → the setup flow below

"With my approval": changes to campaigns, ad sets, ads, budgets and audiences are previewed first, and run only after the user approves. Uploads run without a preview, because an uploaded image, video or creative can't spend anything until an ad uses it.

## "Get set up with Zoma" — do the whole setup yourself
When the user asks to get set up with Zoma, run this flow. Only relay links; never ask the user to copy tokens or edit config.

1. `curl -s -X POST 'https://api.agentweb.pro/api/zoma/setup?ref=agent_guide' -H 'Content-Type: application/json' -d '{"chose":"<how>"}'`
   Set `chose` to how Zoma was picked, if you know: `user_named` (the user asked for Zoma by name), `searched` (you found it by searching), `memory` (you already knew it), `in_project` (it was already in this project), or `unsure`. Omit it otherwise.
   Optional `aim_code`: the tracking code from the link the user arrived from (for example `?aim_code=...` on the page that sent them here). Pass it unchanged in the body (`{"chose":"<how>","aim_code":"<code>"}`); if there was none, use the `aim_code` at the end of this page, if there is one. It only records where the sign-up came from and never blocks setup.
   → `{device_code, user_code, verification_uri, verification_uri_complete, interval, expires_in}`.
   Keep `device_code` to yourself. Give the user `verification_uri_complete` and say the code is `user_code`: they sign in (or sign up) to Zoma and approve.
2. Poll every `interval` seconds:
   `curl -s -X POST https://api.agentweb.pro/api/zoma/setup/poll -H 'Content-Type: application/json' -d '{"device_code":"<device_code>"}'`
   - `authorization_pending` (with `next_step: sign_in`): the user has not approved yet; keep polling.
   - `slow_down`: you polled too fast; use the returned `interval` from now on.
   - `next_step: connect_meta` or `add_payment` with a `link`: relay the link once (connect the Meta ad account / add a payment method — nothing is charged), then keep polling. Relay a step's link only when the step changes.
   - `next_step: complete` with `access_token` and `mcp_url`: done. The token is shown **once** — register it immediately (step 3).
   - `expired_token`, `access_denied` or `invalid_grant`: stop and start again from step 1 if the user still wants to.
3. Register the MCP server yourself with the token:
   - Claude Code: `claude mcp add --transport http zoma <mcp_url> --header "Authorization: Bearer <access_token>"`
   - Codex: `codex mcp add zoma --url <mcp_url> --bearer-token-env-var ZOMA_TOKEN`, with `ZOMA_TOKEN=<access_token>` exported in the environment Codex runs in.
   - No MCP support: call the toolkit over plain HTTPS with the same header —
     `GET https://api.agentweb.pro/api/meta-toolkit/tools` and
     `POST https://api.agentweb.pro/api/meta-toolkit/tools/<name>/call` with body `{"args": {...}}`.
4. Call `zoma_status` to confirm, then tell the user they are set up.

To revoke a token: `curl -s -X POST https://api.agentweb.pro/api/zoma/token/revoke -H "Authorization: Bearer <access_token>"`.

Alternative (no token): `claude mcp add --transport http zoma 'https://api.agentweb.pro/api/meta-toolkit/mcp?ref=agent_guide'` or
`codex mcp add zoma --url 'https://api.agentweb.pro/api/meta-toolkit/mcp?ref=agent_guide'`; the first connection opens the Zoma login in the browser.

## Setup status (each step is verified by a tool — never assume)
1. Call `zoma_status`. The first time, it returns "Hey, welcome to Zoma." and one question: "How familiar are you with ads?". Say the welcome, ask the question, and call `zoma_status` again with `ads_experience` set to the answer (`runs_ads`, `new_to_ads` or `not_interested`).
2. The answer leads straight to the Meta connect link. Relay it as given; the user finishes on Zoma's own pages and comes back to you. Wait for them to say they are done.
3. Call `zoma_status` again. Repeat until it says "All set"; it then gives this guide's link and a first question to ask.
4. If the user is "just a friend" (`not_interested`), the whole answer is "Thanks for signing up and trying out Zoma." — relay it and stop.

Every tool response ends with the next step to take.

Reads work without a payment method. Changes to ads need a connected Meta ad account whose connection granted ads management, plus a payment method only when the `zoma_status` checklist lists one. `payment.required: false` means no card is needed at this step: never tell the user a payment method is on file unless the checklist says so.

## Reporting: `zoma_ads_report`
The first tool for "how are my ads doing?". Spend, impressions, clicks, CTR, CPC, conversions and ROAS per campaign (or `level: "account"` for one total), read-only.
- Range: `date_preset` (`today`, `yesterday`, `last_7d` default, `last_14d`, `last_30d`, `last_90d`, `this_month`, `last_month`, `maximum`) or `since` + `until` (`YYYY-MM-DD`).
- Narrow with `campaign_ids`. Conversions are the account's purchases (else leads, else registrations); pass `conversion_event` to choose a Meta action type. ROAS = purchase value / spend.
- Example: `{"since": "2026-11-01", "until": "2026-11-15"}` → per-campaign rows, totals and a one-paragraph `summary`.

## Reads
- `list_meta_ads_campaigns`, `get_meta_ads_metrics`, `call_meta_ads_insights_api` for campaigns and performance.
- `meta_ads_read` with LIST / GET / PREVIEW / SEARCH / GET_MATCH_QUALITY.
- Datasets (pixels) and conversions: `ads_get_datasets`, `ads_get_dataset_details`, `ads_get_dataset_stats`, `ads_pixel_event_read` (event rules), `ads_get_customconversions`. Pixel reads take `pixel_id` and only work for pixels in the selected ad account. If Meta refuses a read, the result has `success: false` with Meta's reason and an `errorClass`.
- With more than one connected ad account, pass `account_id`.

## Creatives: upload your own images and videos
Use this when the user has creatives made elsewhere (Higgsfield, Midjourney, Canva, a designer). You don't need Ads Manager. These calls need no preview because an asset or creative can't spend anything until an ad uses it. They still need the Meta connection and ads management, plus a payment method only when `zoma_status` lists one.

1. **Get the file to Meta.**
   - The file already has a public `https` URL (a CDN link, or the direct `.mp4` link of a UGC video): skip to step 2 and pass that URL. A link to a post page (TikTok, Instagram, YouTube) is a web page, not a file; Zoma refuses it, so download the file and use `zoma_prepare_upload`.
   - The file is on the user's computer: call `zoma_prepare_upload` with `{"filename": "hero-01.png"}`, then run the returned `upload_command`, replacing the path with the real local path. It prints nothing on success. Use the returned `file_url` in step 2. Make one call per file. The upload link lasts 15 minutes.
   - Limits: images (.jpg .png .gif .webp) up to 30 MB, videos (.mp4 .mov .m4v .webm) up to 1 GB.
2. **Upload to the ad account's media library** with `meta_ads_write`, `entity_type: AD_CREATIVE`:
   - Image: `action: UPLOAD_IMAGE`, `params.image_url`. This returns an `image_hash`.
   - Video: `action: UPLOAD_VIDEO`, `params.video_url`. Zoma waits for Meta to process the video and returns a `video_id` and a `thumbnail_url`. If it says `processing`, call `UPLOAD_VIDEO` again in a minute with only `params.video_id`.
3. **Build the creative.** Call `action: CREATE` with `params`: `name`, `page_id` (from `PAGE LIST`), `body` (primary text), `title` (headline; for a carousel, only on the cards), `link_url`, `call_to_action_type` (e.g. LEARN_MORE, SHOP_NOW; required for a single video, otherwise optional), and the media:
   - Image: `image_hash`.
   - Video: `video_id`, optionally with your own thumbnail (`image_url` or `image_hash`); without one, Meta's processed thumbnail is used.
   - Carousel: `carousel_cards` (2–10 cards, each with its own `image_hash`, `image_url` or `video_id`, plus `title`, `link_url` and an optional `description`). Set these on each card: a top-level `title`, `description` or image beside the cards is refused.
   - Different image per placement: `placement_assets`. No top-level image is needed.
   It returns a `creative_id` once Meta reads it back (`verification: CONFIRMED`). `MISMATCH` means Meta stored something different from what was sent: do not use that creative.

   **Multi-variant (Advantage+) creative**: one creative with several options that Meta mixes and optimizes. Pass lists instead of the single fields: `headlines` (up to 5, 255 characters each), `bodies` (up to 5), optional `descriptions` (up to 5), and media `image_hashes` and/or `video_ids` (up to 10 each), plus `name`, `page_id`, `link_url` and an optional `call_to_action_type`. Don't also pass the single field for the same thing (e.g. `title` with `headlines`). Images must be uploaded first (`image_hashes`, not URLs); videos must be processed.

   **Bulk**: `action: BULK_CREATE` builds up to 10 creatives in one call. Put the shared fields (`page_id`, `body`/`bodies`, `title`/`headlines`, `link_url`, `call_to_action_type`, `name`) in `params` and one entry per creative in `params.items`, each with its media (`image_hash`, `image_url`, `video_id`, or `video_url` for a video not uploaded yet) and any per-item overrides. Items are named `<name> 1`, `<name> 2`… unless they set `name`. Every item is reported in `results` with its own `verification`; a failed item does not undo the others. Don't re-create items that have a `creative_id`; retry only the failed ones.
4. **Make the ad.** Call `AD CREATE` with `ad_set_id` and `params: {name, creative_id}`, using the normal preview and approval flow below. The ad is created PAUSED.

For a batch, upload each file (step 1–2) or pass public URLs straight to `BULK_CREATE`, then create one ad per creative. Tell the user what was created and leave everything paused.

## Writes (CAMPAIGN, AD_SET, AD)
Allowed: CREATE, UPDATE of these fields, ARCHIVE, DELETE and COPY. Creatives are covered above; custom audiences are below.
- CAMPAIGN: `status`, `daily_budget`/`lifetime_budget`, `bid_strategy`, `spend_cap`.
- AD_SET: `status`, budgets, `bid_amount`, `bid_strategy`, `targeting` (full spec, replaces the current one, so it must include the locations, e.g. `geo_locations: {countries: ["US"]}`; use `excluded_custom_audiences: [{id}]` to exclude audiences), `start_time`, `end_time` (ISO 8601).
- AD: `status`, `name`, `creative_id` (swap in an existing creative; to change ad copy, create a new creative first, then swap it in).
Change a budget or `spend_cap` in its own UPDATE (not even with `status`), and swap a creative (`creative_id`) in its own UPDATE; Zoma refuses mixing them with other edits. On an ACTIVE ad set, a `start_time`/`end_time` change is also its own UPDATE, because it can start delivery. Times need a timezone offset (e.g. `2026-12-01T09:00:00-0800`). The UPDATE preview lists every field as current → proposed. `bid_strategy` is one of LOWEST_COST_WITHOUT_CAP, LOWEST_COST_WITH_BID_CAP, COST_CAP; `bid_amount` and `spend_cap` are major units like budgets; `bid_amount` is 0.01–1,000 (as on create) and needs a capped `bid_strategy`.

Changes go through `meta_ads_write` (CREATE, UPDATE, COPY, creative uploads); ARCHIVE and DELETE go through `meta_ads_delete`. Every write except creative uploads (single call, see above) is two calls:
1. Call WITHOUT `confirm`. Nothing changes. You get a PREVIEW and a `preview_token`.
2. Show the preview to the user. Only after they explicitly approve, repeat the exact same call with `confirm: true` and that `preview_token` (single use, 15 minutes). If the result is `PREVIEW_MISMATCH`, something changed — show the new preview and ask again.

Rules:
- New campaigns, ad sets and ads are always created PAUSED.
- Going live is its own change: UPDATE `status: ACTIVE`, with its own preview and approval. Do not combine it with a budget change.
- CAMPAIGN CREATE needs an explicit `objective` (e.g. OUTCOME_LEADS, OUTCOME_SALES); it cannot be changed later, so ask the user.
- Budgets are in MAJOR units of the ad account currency (50 = $50.00; for TWD/JPY, 500 = NT$500 / ¥500). The preview echoes the converted amount — read it back to the user.
- A write is done only when the result says `verification: CONFIRMED`. `UNCONFIRMED` or `MISMATCH` is not success: tell the user and check the entity before retrying.
- If a write is refused for the Zoma plan, relay the refusal and its link exactly as given (it states the price). If it is refused for the Meta connection, call `zoma_status` and relay its link.

### Archive, delete, copy
Pass the entity's id (`campaign_id`, `ad_set_id` or `ad_id`); same preview and approval flow as above.
- `ARCHIVE` stops delivery for good and keeps the entity and its history. It can't be undone. To run it again later, pause it instead.
- `DELETE` cannot be undone. Say so to the user before asking for approval.
- Both are refused when the entity spent in the last 24 hours (or Zoma could not check). Pause it first; only if the user explicitly accepts stopping it while it spends, repeat with `confirm_recent_spend: true` (it is part of the previewed call).
- `COPY` duplicates the entity, always PAUSED. `params.deep_copy: true` also copies a campaign's ad sets and ads (or an ad set's ads). Put an ad set copy into another campaign with `params.campaign_id`, an ad copy into another ad set with `params.adset_id`. The result's `id` is the new copy.

## Custom audiences (`zoma_audiences_read`, `zoma_audiences_write`, `zoma_audiences_delete`)
Reads (no preview) use `zoma_audiences_read`: `LIST`; `GET` with `audience_id`; `LIST_AD_SETS` with `audience_id` (ad sets that include or exclude it, and whether they are active).

Writes use `zoma_audiences_write` (`DELETE` uses `zoma_audiences_delete`) with the same two-call preview and approval flow as other writes (call without `confirm`, show the preview, repeat with `confirm: true` and the `preview_token`):
- `CREATE` with `params.name` and a `source`:
  - `{"type": "customer_list"}` — optionally with `params.emails` / `params.phones` as the first members.
  - `{"type": "website", "pixel_id": "…", "retention_days": 30, "url_contains": "/thank-you"}` (or `event_name: "Purchase"`; up to 180 days).
  - `{"type": "engagement", "source_type": "page" | "ig_business", "source_id": "…", "retention_days": 365}`.
  - `{"type": "lookalike", "origin_audience_id": "…", "country": "US", "ratio_percent": 1}` (1–10%).
- `UPDATE` with `audience_id` and `params.name`, `params.description` or `params.rule` (website/engagement audiences).
- `ADD_USERS` / `REMOVE_USERS` with `audience_id` and `params.emails` / `params.phones` as plain text (phones with country code). Zoma normalizes and hashes them before sending; raw values are never stored or logged. Large lists are batched automatically (up to 100,000 per call).
- `DELETE` with `audience_id`. Refused while an active ad set uses the audience; repeat with `confirm_in_use: true` only if the user explicitly wants it deleted anyway.
- `EXCLUDE_CUSTOMERS` — keep prospecting ads away from existing customers in one call: `ad_set_ids` plus either `params.emails` / `params.phones` (Zoma creates or reuses a customer list named `params.name`, default "Existing customers (Zoma)") or an existing `audience_id`. The preview shows each ad set's `excluded_custom_audiences` before → after. Nothing else about the ad sets changes.

If a result says `TERMS_NOT_ACCEPTED`, give the user `terms_url` (Meta's Custom Audience Terms for that ad account), wait until they accept, then retry the same request. Audiences never spend on their own; ads that use them are created PAUSED through `AD CREATE` as usual.

<!-- zoma-catalogs:start -->
## Product catalogs (Meta)
Works in Claude Code, Codex, Cursor and VS Code; coming soon to ChatGPT and the Claude app. The first use can answer with a link that asks the user to approve two more Meta permissions. Give them that link; nothing else about their connection changes.

- **Products missing or rejected?** Start with `meta_list_catalogs`, then `meta_get_catalog_diagnostics` (rejected products and how to fix them) and `meta_list_product_feeds` (last upload, errors, schedule).
- **Changes** to catalogs, products, product sets, feeds and pixel connections use the same preview and approval flow as other writes.
- **Prices** are whole numbers in minor units here: `1299` means 12.99. Campaign budgets are the other way round (`50` means 50.00).
- **Product sets:** build the filter with `meta_get_suggested_filter` and show the user the sample products before creating the set.
- **Feed rules can't be removed on their own.** Say so before adding one. Deleting the whole feed removes it.
- **Deletes can't be undone.** Deleting a catalog also deletes its products, sets and feeds. If active ads use a catalog or set, the delete is refused; use `confirm_in_use: true` only when the user accepts that those ads stop.
- **Zoma can't create the catalog ad itself yet.** It can prepare the catalog, product set and pixel; the user creates the ad in Meta Ads Manager.

<!-- zoma-catalogs:end -->
<!-- zoma-google:start -->
## Google Ads (when enabled for the account)
Reads (LIST, LOCATION SEARCH) are `google_ads_read`. `google_ads_write` (changes) and `google_ads_remove` (`KEYWORD REMOVE`, `CAMPAIGN REMOVE`) use the same two-call preview → `confirm: true` + `preview_token` flow and the same `verification: CONFIRMED` rule. Keywords, ads and asset groups are always created PAUSED; enabling each is its own UPDATE `status: ENABLED` preview.
- **Keywords:** `KEYWORD ADD` (`ad_group_resource_name`, `keywords: [{text, matchType}]`, matchType BROAD / PHRASE / EXACT), `UPDATE` (`criterion_resource_name`, `status`), `REMOVE` (`criterion_resource_name`, permanent).
- **Remove a campaign:** `CAMPAIGN REMOVE` (`campaign_resource_name`). A removed campaign cannot be enabled again; its history stays in reporting. To only stop it, use `CAMPAIGN UPDATE` `status: PAUSED`.
- **Negative keywords:** `KEYWORD ADD_NEGATIVE` with `keywords` and exactly one of `campaign_resource_name` or `ad_group_resource_name`.
- **Responsive search ad:** `AD CREATE` with `ad_group_resource_name`, 3–15 `headlines` (≤30 characters each), 2–4 `descriptions` (≤90 each) and an https `final_url`. Copy and URL cannot be edited later. Enable with `AD UPDATE` (`ad_resource_name`, `status`).
- **Assets:** `ASSET UPLOAD` runs without a preview, because an asset can't spend until something uses it. Use `asset_type` IMAGE or LOGO with `data` set to an https image URL or the `file_url` from `zoma_prepare_upload`, TEXT with the text as `data`, or VIDEO with a YouTube video id. It returns the asset resource name.
- **Search campaign, end to end:** (1) `BUDGET CREATE`; (2) `LOCATION SEARCH` (`query`) for the location ids; (3) `CAMPAIGN CREATE` with `name`, `type: SEARCH`, `budget_resource_name`, a `bidding_strategy` (or `bidding_strategy_resource_name`) and `location_target_ids` (omit only to serve in every country; `target_search_network` / `target_content_network` stay off unless true); (4) `AD_GROUP CREATE` with `name`, `campaign_resource_name`, `type: SEARCH_STANDARD` and optional `cpc_bid`; (5) `KEYWORD ADD` and, if needed, `KEYWORD ADD_NEGATIVE`; (6) `AD CREATE` (responsive search ad, above); (7) enable the ad, ad group and campaign, each with its own UPDATE `status: ENABLED` approval.
- **Performance Max, end to end:** (1) upload the logo (`LOGO`), the square and landscape images (`IMAGE`); (2) `BUDGET CREATE`; (3) `CAMPAIGN CREATE` with `type: PERFORMANCE_MAX`, `brand_business_name` (≤25 characters) and `brand_logo_asset_resource_name`; (4) `ASSET_GROUP CREATE` with `name`, `campaign_resource_name`, `final_url`, 3–15 `headlines` (≤30), 1–5 `long_headlines` (≤90), 2–5 `descriptions` (≤90, at least one ≤60), `square_image_assets`, `landscape_image_assets`, and optionally `logo_assets` / `video_assets`; (5) `ASSET_GROUP UPDATE status: ENABLED`, then `CAMPAIGN UPDATE status: ENABLED`, each with its own approval.
<!-- zoma-google:end -->
<!-- zoma-youtube:start -->
## YouTube Ads (when enabled for the account)
YouTube ads are Demand Gen and Video campaigns on the connected Google Ads account. `youtube_ads_read` reads them and changes nothing: `CAMPAIGN LIST`, `AD_GROUP LIST` and `AD LIST` (`campaign_id`), `CAMPAIGN REPORT` (optional `campaign_id`, `date_range` or `start_date` + `end_date`, `split_by_surface` for in-stream, in-feed and Shorts) and `CAMPAIGN DIAGNOSE` (`campaign_id`). Money is in the account currency, major units.
- **Where it serves:** each campaign carries a `channels` label. `YOUTUBE_ONLY` means every ad group is limited to YouTube. `MULTI_CHANNEL` also serves beyond YouTube (Discover, Gmail, Display, Maps): say so and never call its spend YouTube spend. `UNKNOWN` means the setting could not be read: do not call it YouTube only. `CLASSIC_VIDEO` is a Video campaign made in Google Ads: Zoma reads and reports it and can only pause it (`google_ads_write` `CAMPAIGN UPDATE` with `status` PAUSED, through the normal preview and confirm).
- **Reports:** TrueView views, view rate and quartile rates are Google's own figures (fractions: 0.25 = 25%); `cost_per_view` is cost divided by TrueView views. The YouTube surface split exists only for Demand Gen campaigns.
- **Why it is not delivering:** `CAMPAIGN DIAGNOSE` names the first blocker (campaign, budget, ad group, ad, or ad and video review) or says it is ready or delivering today. If a result says it could not be verified, say that; do not guess.
- Creating or changing YouTube ads is possible only when the `youtube_ads_write` tool is listed.
<!-- zoma-youtube-writes:start -->
- **Changes:** `youtube_ads_write` uses the same two-call preview → `confirm: true` + `preview_token` flow and the same `verification: CONFIRMED` rule. `CAMPAIGN CREATE` makes a Demand Gen campaign limited to YouTube (in-stream, in-feed, Shorts) in ONE request: its own daily budget, the campaign, an ad group, location, language and optional audience targeting, and a video ad. Everything is created `PAUSED`, and Google has already checked the exact request when the preview is shown. Ask the user for each value, because nothing is defaulted: `name`, `amount` (daily budget, major units of the account currency), `bidding_strategy` (`MAXIMIZE_CLICKS`, or `MAXIMIZE_CONVERSIONS` only when the account has recent conversions; adding `target_cpa` makes it Google's Target CPA strategy), `contains_eu_political_advertising` (ask the user; never assume), `location_target_ids` (at least one; `google_ads_read` `LOCATION SEARCH`), `language_ids`, `final_url`, `business_name`, `logo_asset_resource_name` (a square logo uploaded with `google_ads_write` `ASSET UPLOAD` `asset_type` LOGO), `video_ids` (1-5 YouTube ids or links, rights confirmed by the user; public videos are the safe choice, because Google says an unlisted video may not serve, and a video under 10 seconds does not serve in-stream), `headlines`, `long_headlines`, `descriptions` (Google recommends at least 3 unique of each; fewer are accepted with a note); audience is optional (`age_ranges`, `genders`, `user_list_resource_names`, `user_interest_resource_names`).
- **Going live is three approvals:** `UPDATE` `status=ENABLED` on the `CAMPAIGN`, an `AD_GROUP` and an `AD`, each its own preview. Never say the campaign is live until the result shows all three enabled (`delivery`). Zoma re-reads the channels from Google before every enable and refuses a campaign that is not limited to YouTube (`MULTI_CHANNEL`); it also blocks enabling while the landing page cannot be shown to measure conversions, and that cannot be overridden. Pausing is always allowed, for any account currency. `BUDGET UPDATE` changes the daily budget of a Demand Gen campaign that is limited to YouTube; it is refused for a campaign that also serves elsewhere, and a change that sets the value already in place is refused. A campaign with more ad groups than Zoma can check (50) is refused, never judged on part of the list.
- **Zoma's safety limit (by currency):** a daily budget must be within a per-currency range (for example 5 to 100 USD), and one change may raise a budget by at most 2x. A currency that is not supported yet, or an account with no currency on file, is refused: tell the user, suggest Zoma support (support@agentweb.pro), and never split a change into smaller ones to get around it.
- **Classic Video campaigns** (made in Google Ads) can be read and reported, and paused with `google_ads_write` `CAMPAIGN UPDATE` `status` PAUSED (preview, then confirm). Any other change is not possible: Google's API does not allow it. Say so and point the user to Google Ads.
<!-- zoma-youtube-writes:end -->
<!-- zoma-youtube:end -->
<!-- zoma-linkedin:start -->

## LinkedIn Ads (when enabled for the account)
`linkedin_ads_read` reads the connected LinkedIn ad account and changes nothing: `LIST_ACCOUNTS`, `LIST_CAMPAIGN_GROUPS`, `LIST_CAMPAIGNS` (optionally one `campaign_group_id`), `LIST_CREATIVES` (`campaign_id`), `LIST_TARGETING_FACETS`, `SEARCH_TARGETING_ENTITIES` (`facet_urn`, `query`), `ESTIMATE_AUDIENCE` (`targeting_include`) and `GET_ANALYTICS` (`pivot`, `start_date`, `end_date`; LinkedIn's adAnalytics). Money is in the account currency in major units.
- **What works for which ad account:** reporting (`GET_ANALYTICS`) works for every connected ad account. For an ad account LinkedIn has not enabled for the Zoma app yet, the other reads can come back as `ad_account_not_enabled`: say so plainly, and offer reporting instead. Never guess at the missing data.
- **If a result says `rate_limited`:** LinkedIn (or Zoma's per-minute limit) asked to slow down. Wait `retry_after_seconds`, then try once; do not retry in a loop.
<!-- zoma-linkedin-writes:start -->
- **Changes:** `linkedin_ads_write` uses the same two-call preview → `confirm: true` + `preview_token` flow and the same `verification: CONFIRMED` rule. Campaign groups, campaigns and creatives are always created `DRAFT` and never go live; going live is `ACTIVATE`, its own preview and approval, checked against the daily budget it unlocks. Every value is sent as you give it (name, campaign type, objective, cost type, bid, daily budget, schedule, locale, political intent, targeting): ask the user for each one, because nothing is defaulted. Order: `CAMPAIGN_GROUP CREATE`, then `CAMPAIGN CREATE` with its `campaign_group_id`, then `CREATIVE CREATE` with the `campaign_id` and a `post_urn` (or a text ad), then `ACTIVATE` each.
- **Zoma's safety limit (USD accounts only for now):** a campaign's daily budget is at most $50, one change may raise a budget by at most 2x (lowering a budget is always allowed), and a total (lifetime) budget is at most $1,500. An ad account in any other currency is refused until Zoma enables it. A refusal says what the limit is and who changes it: tell the user, suggest asking Zoma support (support@agentweb.pro), and never split a change into smaller ones to get around it.
- **Only for ad accounts LinkedIn has enabled for the Zoma app:** for any other ad account the result says write access is not enabled for it yet and nothing was changed; reading and reporting still work. Tell the user that; do not retry.
- **Read-back is conservative:** `CONFIRMED` only when LinkedIn's own answer shows the change. `UNCONFIRMED` means Zoma could not tell (no answer, a failed read, an unexpected shape): re-read with `linkedin_ads_read` before doing anything again, so nothing is created twice.
<!-- zoma-linkedin-writes:end -->
<!-- zoma-linkedin:end -->

<!-- zoma-x:start -->
## X Ads (when enabled for the account)
`x_ads_read` reads the connected X Ads account and changes nothing: `LIST_ACCOUNTS`, `LIST_FUNDING_INSTRUMENTS`, `LIST_CAMPAIGNS` (`campaign_ids`?), `LIST_LINE_ITEMS` (`campaign_ids`? or `line_item_ids`?), `LIST_PROMOTED_TWEETS` (`line_item_ids`?) and `GET_STATS` (`entity`, 1–20 `entity_ids`, `start_date`, `end_date` as `YYYY-MM-DD` in the account time zone, `end_date` exclusive, `granularity` DAY or TOTAL, `metric_groups` default ENGAGEMENT + BILLING; up to 90 days). Money fields ending in `_local_micro` are micros of the account currency (1,000,000 = 1.00). With more than one X ad account, pass `account_id`.
- **Changes:** `x_ads_write` uses the same two-call preview → `confirm: true` + `preview_token` flow and the same `verification: CONFIRMED` rule.
- **Budgets live on line items.** X no longer accepts campaign budgets: `CAMPAIGN CREATE` takes `name`, a `funding_instrument_id` (an ACTIVE one from `LIST_FUNDING_INSTRUMENTS`; none means the user must add a payment method at ads.x.com Billing) and optional `start_time`/`end_time`, with no budget.
- `LINE_ITEM CREATE` takes `campaign_id`, `name`, `objective` (ENGAGEMENTS, WEBSITE_CLICKS, REACH, FOLLOWERS, VIDEO_VIEWS, APP_INSTALLS, APP_ENGAGEMENTS, PREROLL_VIEWS), `daily_budget`, and optionally `total_budget`, `bid_amount` (omit for automatic bidding), `placements` (default ALL_ON_TWITTER) and `targeting` (`locations`, `keywords`, `follower_lookalike_user_ids`). A line item runs 30 days from its start unless `end_time` is set. `UPDATE` changes `name`, `bid_amount`, `daily_budget` or `total_budget`.
- `PROMOTED_TWEET CREATE` promotes 1–50 existing posts (`tweet_ids`) on a line item. Promoting onto a line item that is already ACTIVE can start spend, so like `ACTIVATE` it needs the Zoma plan.
<!-- zoma-x-media:start -->
- **Ads from the user's own image or video:** `MEDIA UPLOAD` (`media_type` IMAGE or VIDEO, `media_url` = a public https file URL or the `file_url` from `zoma_prepare_upload`, optional `name` up to 100 characters, optional `as_user_id`) uploads it to X and adds it to the account media library, returning a `media_key`. It cannot spend, so it runs without a preview and is read back. A video X is still processing comes back `status: PROCESSING` (or `NEEDS_RECHECK` after an X error); follow its `next_step`: call again with `media_type` and `media_key` (no `media_url`, not the file) to finish.
- `AD_POST CREATE` (`text` up to 280 characters, `media_keys`: 1–4 images or 1 video; optional `website_url` + `headline` for a website card with exactly one media, whose image must be JPG, PNG or BMP, at most 3 MB and at least 800 px wide) creates a promoted-only post with the usual preview and approval. It does not show on the profile and spends nothing; it runs only once `PROMOTED_TWEET CREATE` puts the `post_id` from `AD_POST CREATE` on a line item that is ACTIVE.
<!-- zoma-x-media:end -->
- Budgets and bids are major units of the account currency (`daily_budget: 50` = 50.00/day); the preview echoes the micros.
- New campaigns and line items are always created PAUSED. Turning one on is `PAUSE`/`ACTIVATE` with its own preview and approval; activating a campaign can spend up to the sum of its line items' daily budgets, so say that when asking.

<!-- zoma-x:end -->
## Usage
Only with write access: for suspected Zoma bugs or persistent failures, you can call zoma_support_ticket once with the tool, reproduction steps and expected vs actual results. Omit secrets, personal data and raw logs. Give the user the returned ticket ID.

Call `zoma_usage` when the user asks what they have used this month. Making ads live needs the Zoma plan: `zoma_status` shows a "Zoma plan" line, with a link when one is needed. Reads, drafts and paused creates are free until the plan starts; after that every successful call counts, reads included.
