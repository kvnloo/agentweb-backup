## ENG-3784: a Zoma boost no longer says that nothing was created when the campaign may exist (2026-12-26)

When Meta gave no definite answer to the first request of `ads_boost_ig_post`, the message said that the campaign may or may not exist and then "Nothing was created." An agent could run the boost again and leave a second paused campaign. `mcp/metaToolkitBoost.ts` now leaves that sentence out in this case; a campaign that Meta refused still gets it.
