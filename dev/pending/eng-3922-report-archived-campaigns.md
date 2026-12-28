## ENG-3922: zoma_ads_report counts archived campaigns named in campaign_ids (2026-12-27)

Meta leaves archived objects out of an insights read that has a filter, unless the filter names their status. `zoma_ads_report` filtered by `campaign.id` only, so an archived campaign that spent came back as "No delivery in this range". The filter now names every campaign status. Without `campaign_ids` there is still no filter.
