## Zoma: fixes from the LinkedIn Ads prod live test (2026-12-16)

- **How found:** the first full prod run of `linkedin_ads_read` / `linkedin_ads_write` (mvarma, account 551713854, Claude Code client) right after `ZOMA_LINKEDIN_ADS_ENABLED=true`. Reads, preview → confirm writes, read-back and the refusals all behaved; these four were wrong.
- **Group status filter:** `LIST_CAMPAIGN_GROUPS` with `COMPLETED` in `status` failed the whole call: LinkedIn answers `"COMPLETED" is not an enum symbol` for groups (COMPLETED is a campaign status only). The handler now drops it for groups and answers an empty list when it was the only status; campaigns still send it.
- **Next step after LinkedIn calls:** reads pointed at `zoma_ads_report` (Meta only); confirmed writes said "campaigns, ad sets and ads stay PAUSED" (Meta wording; LinkedIn creates DRAFT). Both now have LinkedIn wording in `zomaNextStep`.
- **zoma_usage:** "Writes sent to Meta: N" counted LinkedIn (and Google / X) writes too; it now says "Writes sent to ad platforms".
- **Stale test:** `zomaLinkedInAdsManifest` still expected `openWorldHint: false` on `linkedin_ads_write`; 6df1dc0d0 made writes that can make ads live open-world on purpose. The expectation now matches.
- **Store review:** no change to anything ChatGPT or claude.ai clients see except the zoma_usage line text; LinkedIn tools stay held back from both (`LINKEDIN_HIDDEN_DIRECTORY_CLIENTS`).
- **Gotcha:** LinkedIn Campaign Manager offers only Delete (no Archive) for a DRAFT campaign group; direct Campaign Manager URLs bounce to the new-advertiser wizard on an account with no live campaigns (click "Create later", then use the side nav).
