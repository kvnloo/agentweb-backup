## ENG-3970: Zoma reads the next page when Meta sends only a link (2026-12-29)

- When Meta leaves `cursors` out, the checks that a pixel, A/B test or lift study belongs to the ad account, the search for the Instagram post to boost and the custom conversion check now take the cursor from the next-page link (`nextCursor` in `metaToolkitPaging.ts`), instead of stopping after page 1.
- The pixel, custom conversion, experiment and activity lists give the agent that cursor as `paging.cursors.after` (`cursorsOf`).
- Not changed: `metaLaunchGate.ts` and `metaService.ts`, which Emma also uses, still need `paging.cursors.after`.
