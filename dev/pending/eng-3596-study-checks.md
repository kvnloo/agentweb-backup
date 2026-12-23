## ENG-3596: Zoma's A/B test checks read every study and check a new start time (2026-12-23)

- The "campaign is already in a study" check read only the ad account's first 100 studies, so a running study further down was missed. It now reads every page.
- An A/B test update with only a new start time is now held to the 4 to 90 day rule, like one with only a new end time.
- Code: `backend/src/mcp/metaToolkitExperimentWrites.ts`.
