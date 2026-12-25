## ENG-3732: X Ads changes dropped an argument they couldn't apply (2026-12-25)

- Seen live on X account 18ce55wnt03: a LINE_ITEM UPDATE with `name` and `end_time` previewed only the rename, and LIST_CAMPAIGNS with `line_item_ids` listed every campaign.
- `ACCEPTED` in `xAdsToolkitWrites.ts` and the `*_READ_ARGS` tables in the X and LinkedIn manifests name what each action uses. Anything else is refused by name; empty values are not. When an action learns a new argument, add it there too, or the call is refused.
- `zoma_industry_benchmark` refuses what its schema doesn't list.
