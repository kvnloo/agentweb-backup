## ENG-3817: editing a Google search ad keeps its pinned headlines (2026-12-26)

- `google_ads_write` AD UPDATE sent all headlines (or descriptions) as plain text, which removed every pinned position, also from texts that stayed. `updateResponsiveSearchAdContent` now reads the ad first and sends the pin of each text that stays.
- The preview names the pins that stay and those that go with their text. A pin that is missing on read-back is a MISMATCH.
