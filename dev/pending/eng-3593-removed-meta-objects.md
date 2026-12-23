## ENG-3593: meta_ads_write refuses changes to deleted and archived Meta objects before the preview (2026-12-23)

- Meta still returns a deleted or archived campaign, ad set or ad when it is read by id, but refuses to change it. An archived one can only be renamed or deleted (Meta's docs). `meta_ads_write` previewed such an UPDATE as normal, so the user approved something that could only fail. It is now refused first. Same fix as ENG-3591 for Google; X and LinkedIn already had it.
- Setting an object to ACTIVE is also refused when Meta can't read it, because its status is then unknown. Other changes still preview, so a user can pause a running ad while Meta's reads fail.
- An ad whose campaign or ad set is archived is not caught: only the object being changed is read.
- Code: `refuseGoneObject` in `backend/src/mcp/metaToolkitWrites.ts`.
