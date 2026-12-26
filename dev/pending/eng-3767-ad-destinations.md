## ENG-3767: Zoma finds the website behind catalog ads (2026-12-25)

- `creativeLinks` in `mcp/zomaIndustryBenchmark.ts` is now the one list of places Meta keeps an ad's link. It includes `object_story_spec.template_data`, where catalog ads have it. The industry benchmark and the measurement report both use it.
- The measurement report says an engagement or link clicks campaign has no destination URL only when it could see that. For ads made from an existing post, or when Meta lists no ad, it says the destination could not be checked.
