## ENG-3857: emma_search_tools finds the organization tools, in one order for every key (2026-12-27)

`organization` and `organizations` count as `org` in `searchTools`, so they find the tools that `org` finds. The weight of a word is counted over all unlisted tools before the ones the caller can't call are left out, so two API keys get the tools they share in the same order. Which tools a key can find is unchanged.
