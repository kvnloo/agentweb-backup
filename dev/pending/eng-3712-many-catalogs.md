## ENG-3712: Zoma's reads of every catalog have a time limit (2026-12-25)

`meta_event_source_get_catalogs`, `meta_event_source_get_health` and `meta_list_dpa_eligible_catalogs` read each catalog of
the business one after another. Since ENG-3597 lists every catalog, that could take minutes. `readForEach` in
`metaToolkitPaging.ts` now reads 5 at a time and starts no new catalog after 30 seconds. An answer that is cut short says
`truncated: true` and how many catalogs were checked, and `healthy` is `null` if no connected catalog was found by then.
Use `readForEach` for any new tool that makes one Meta read per catalog.
