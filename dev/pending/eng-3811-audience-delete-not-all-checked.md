## ENG-3811: the audience delete preview says when not every ad set was checked (2026-12-26)

- `zoma_audiences_delete` said "No ad sets in this account use it." after the user had accepted a delete without the full check. The preview now repeats that there are too many ad sets to check them all, and a preview made after a full check no longer confirms a delete made without one.
- `nextCursor` in `metaToolkitPaging.ts` takes the cursor from Meta's next-page link when `cursors` is missing. The audience lists and the A/B test in-use check use it; a next page without any cursor makes an audience list incomplete.
