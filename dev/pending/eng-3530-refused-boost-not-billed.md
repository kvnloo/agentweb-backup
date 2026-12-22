## ENG-3530: a boost that Meta refused is no longer counted or billed (2026-12-22)

`ads_boost_ig_post` was counted as usage and billed even when Meta refused it and nothing was created. It now
follows the same rule as every other Zoma write: a call that failed is not counted. A partly created boost and
a preview still count.
