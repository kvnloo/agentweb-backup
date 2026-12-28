## Zoma: the agent guide explains the product catalog tools (2026-12-28)

`backend/docs/meta-toolkit-skill.md` (served as `/api/meta-toolkit/reference.md`) named the catalog tools but did not say how to use them. The new section sits between `zoma-catalogs` markers, so the `ZOMA_META_CATALOGS` kill switch removes it. The trap worth knowing: prices in the catalog tools are whole numbers in minor units (1299 = 12.99), while budgets are in major units (50 = 50.00).
