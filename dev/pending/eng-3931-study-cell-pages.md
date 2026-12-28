## ENG-3931: every campaign of a study cell counts, not only the first 25 (2026-12-28)

Meta returns 25 entries of a nested list unless the request sets a limit. The check for campaigns that are already in a study (`campaignsInStudies` in `mcp/metaToolkitExperimentWrites.ts`) and the two experiment get tools (`EXPERIMENT_FIELDS.detail` in `mcp/metaToolkitExperiments.ts`) set none, so from the 26th campaign of a cell on, a campaign counted as free for a new test. Both now ask for 500, like the check after a create.
