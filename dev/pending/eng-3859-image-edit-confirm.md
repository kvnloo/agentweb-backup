## ENG-3859: generate_image over MCP can edit an image (2026-12-27)

- An outside agent that passed `input_images` was asked to confirm, but the tool had no `confirm` input and the route dropped it, so it was asked again without end. `confirm` now goes from the tool through `/api/emma/generate-image` to the existing check. Only `true` counts.
- The tool said `size` defaults to `auto`; it has always sent `1024x1024`, and now says so.
