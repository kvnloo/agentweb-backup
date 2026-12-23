## ENG-3591: google_ads_write refuses changes to removed Google Ads objects before the preview (2026-12-23)

- Google still returns a removed campaign, ad group, ad, keyword, asset group or budget when it is read by resource name, with status `REMOVED`, but refuses every change to it. `google_ads_write` previewed such a change as normal, so the user approved something that could only fail. It is now refused first, with the sentence `youtube_ads_write` already used.
- Not covered: an edit, pause or new ad under an ad group whose campaign is removed. Those calls don't read the campaign.
- Code: `refuseRemoved` in `backend/src/mcp/googleToolkitWrites.ts`.
