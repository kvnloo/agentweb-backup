## ENG-3887: publishing or undoing a landing page answers with the page's own domain (2026-12-27)

- `emma_edit_landing_page` returned the raw `*.vercel.app` address after a publish, although the publish route also gives `live_url`, the domain attached to the page. It now returns `live_url`, and the Vercel address only when there is no live one.
- The undo route (`revert-publish`) names the live address in its message and also returns `live_url`. `deployed_url` is unchanged.
