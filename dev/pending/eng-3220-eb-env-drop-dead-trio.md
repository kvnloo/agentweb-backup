## ENG-3220: stop setting three dead env vars on the backend EB environment (2026-11-30)

`backend/.ebextensions/99-enigma-eng2070.config` no longer sets `OPENROUTER_GATEWAY_TASK_CLASSES`, `DISCORD_INVITE_URL` or `GCS_BUCKET`. Nothing in `backend/` reads them. The empty values went into this file in #3033 (Sep 23) to stay under the 4,096-byte EnvironmentVariables limit, but the empty names still cost 62 bytes (`name=` each). The partner portal's `DISCORD_INVITE_URL` is a hard-coded constant in `partner-portal/src/config.ts`, not this variable.

Removing the names directly does not work while this file sets them. CloudTrail shows `harsha-swarm` removed all three from prod-3 with `--options-to-remove` on 2026-11-23 (10:14 UTC, the update that also set `ZOMA_WEEKLY_REPORT_ENABLED`). The update completed, yet the names were still on prod-3 on 2026-11-30, because the running bundle's copy of this file keeps loading them.

Expected effect: per AWS's precedence rules, settings that come only from `.ebextensions` go back to their default (absent) when a deploy no longer contains them. So the deploy of this change should drop the three names by itself.

After the deploy, read prod-3's environment settings. If any of the three is still listed, investigate first (for example a saved configuration) rather than repeating the removal. A direct removal is a full configuration deployment on prod and needs Harsha's side (`harsha-swarm`); vendor credentials cannot complete one.

Prod-3 on 2026-11-30 held 85 vars / 3,968 bytes. The Dec 1 billing job adds 60 bytes, and this change frees 62.

Rollback: re-add the three lines (empty values) and redeploy; no behaviour depends on them. Rolling prod back to any older backend version also brings the three names back (+62 bytes). Once that room has been used by new flags, such a rollback could exceed the 4,096-byte limit.
