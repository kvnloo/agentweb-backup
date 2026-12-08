## ENG-2840: emma_edit_landing_page no longer offers plain-language revising (2026-12-08)

Every revise call failed: the tool sent `instructions` where the generator's iterate route requires `message`. Sending
`message` would not have fixed it. Iterate edits the page in the generator, not on `draft/agentweb-preview`, so the
preview would not show the change and `publish: true` would ship whatever else the draft held.

The tool now previews, publishes or reverts only. An edit is written with `list_landing_page_files`,
`read_landing_page_file` and `update_landing_page_files`. A call that still passes `instructions` changes and publishes
nothing, and says so. A preview answer now carries `build_status` (and `build_error`), and takes the `commit_sha` of the
staged change so an older build is not shown as the preview.

Found in review and fixed with it:
- With `instructions` gone every publish of a page looked identical, so a second one was refused for 10 minutes. The tool
  now counts as safe to repeat, like `publish_landing_page_changes`.
- A key with `content:publish` and `tools:execute` is now offered the page list, file and publish tools in `tools/list`
  (many clients can only call listed tools). A key without `tools:execute` could not call them and is no longer offered
  the publisher.
- A call carrying both `instructions` and `revert_last_publish` is refused rather than rolling the live page back.
- `update_landing_page_files` could fail with "Not Found" right after a publish: the draft it had just recreated was not
  visible to GitHub yet. That 404 is now retried, only when the branch was created by the same request.

**Found, not fixed.** When publish answers `draft_behind_main`, it says to re-run the edit, but
`update_landing_page_files` does not rebuild the draft on `main`.
