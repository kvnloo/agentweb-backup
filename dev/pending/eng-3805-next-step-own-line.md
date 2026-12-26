## ENG-3805: the "Next step" block of a Zoma answer starts with a line break (2026-12-26)

- Zoma sends the result and the next step as two text blocks. Hermes joins the blocks of a failed call with nothing between them (`_error_result_text`), so a reconnect link ended in `auth_type=rerequestNext`.
- `toolResultContent` in `routes/metaToolkit.ts` now starts the second block with a line break. Don't trim it: a client that joins with a line break only shows an empty line.
