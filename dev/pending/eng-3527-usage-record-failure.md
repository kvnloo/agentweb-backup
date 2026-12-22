## ENG-3527: a completed Zoma ad change is no longer reported as an error when our usage row cannot be saved (2026-12-22)

Every Zoma tool call ends by saving an `mcp_tool_used` row. When that save failed, the error replaced the
result, even though the ad platform had already applied the change, so an agent could retry and create a
duplicate. `meter` in `metaToolkitGateway.ts` now logs the failure and returns the result. An executed write
says `metering: failed: this write executed but was not recorded in usage`, as it already did when the
separate write record failed. YouTube Ads already did this.

`ads_boost_ig_post` was also counted and billed when Meta refused it and nothing was created. It now follows
the same rule as every other write: a call that failed is not counted.
