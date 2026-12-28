## ENG-3941: Meta ad sets for reach and impressions without a bid cap (2026-12-28)

- `META_GOAL_BID_STRATEGY_MAP` in `utils/metaConstants.ts` allowed only a bid cap or cost cap for `REACH` and `IMPRESSIONS`, and `META_GOAL_BILLING_MAP` had no `IMPRESSIONS` row. So we refused a reach ad set with Meta's default bidding, and every impressions ad set, before Meta was asked.
- Real Meta accepted both without a cap (`validate_only`, in a traffic campaign on our own ad account; the account has no awareness campaign to try).
- Now both goals take `LOWEST_COST_WITHOUT_CAP` as well, and `IMPRESSIONS` is billed by impressions. The sandbox's data check reads the same tables.
