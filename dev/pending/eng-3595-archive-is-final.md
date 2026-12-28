## ENG-3595: Zoma says that archiving a Meta campaign is final (2026-12-23)

- The DELETE preview said "Archive instead if the user may want it back", but Meta never lets an archived campaign, ad set or ad run again; it can only be renamed or deleted. Both previews now say the change can't be undone and name pausing as the choice for later. The `meta_ads_delete` description says the same.
- The pausing advice is left out when the object, or the campaign or ad set above it, is already archived or deleted. The public guide (`backend/docs/meta-toolkit-skill.md`) no longer says to prefer archiving over deleting.
- Only the texts changed. Code: `backend/src/mcp/metaToolkitLifecycle.ts`, `backend/src/mcp/metaToolkitManifest.ts`.
