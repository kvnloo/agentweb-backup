## ENG-2840: emma_edit_landing_page no longer offers plain-language revising (2026-12-08)

Every revise call failed: the tool sent `instructions` where the generator's iterate route requires `message`. Sending
`message` would not have fixed it. Iterate edits the page in the generator, not on `draft/agentweb-preview`, so the
preview would not show the change and `publish: true` would ship whatever else the draft held.

The tool now previews, publishes or reverts only. An edit is written with `list_landing_page_files`,
`read_landing_page_file` and `update_landing_page_files`. A call that still passes `instructions` changes and publishes
nothing, and says so. A preview-only answer now carries `build_status` (and `build_error`).
