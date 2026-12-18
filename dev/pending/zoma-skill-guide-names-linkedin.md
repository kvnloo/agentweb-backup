## Zoma: agent guide title names LinkedIn when LinkedIn Ads is on (2026-12-16)

- `/api/meta-toolkit/skill.md` already served its LinkedIn Ads section once `ZOMA_LINKEDIN_ADS_ENABLED` went on in prod (2026-12-16), but the title and intro, built by `zomaSkillDocTitle` in `routes/metaToolkit.ts`, still read "Meta, Google and X". An agent reading the guide for a LinkedIn job could conclude Zoma has no LinkedIn.
- The title now lists every enabled platform in the order Meta, Google, LinkedIn, X, and the "do not call ... directly" line names the LinkedIn Marketing API.
