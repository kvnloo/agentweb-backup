## ENG-3722: a Google Ads report takes campaign_ids as text or numbers (2026-12-25)

AI clients send `campaign_ids` to `call_google_ads_reporting_api` as a list, as `"1,2"`, as `'["1","2"]'` or as a number. `handleCallGoogleAdsReportingApi` now reads all of these with `namesFromArg`, as the Meta report does. Before, text failed with "campaignIds.join is not a function", and a bare number was dropped, so the dashboard covered every campaign in the account.

Don't pass a tool's list argument to a query as it came: `value?.length` is undefined for a number or an object, which reads as "no filter".
