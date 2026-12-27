## ENG-3901: Zoma refuses an ad schedule that ends before it starts (2026-12-27)

Zoma now refuses these before the preview, with the existing sentence "end_time must be after start_time.":

- X: a new campaign or line item whose `end_time` is not after its `start_time`.
- LinkedIn: `CAMPAIGN UPDATE` or `ACTIVATE` with a new start at or after the stored end, because the stored end is sent along.
- Meta: `AD_SET UPDATE` with one new time that doesn't fit the stored other one. A stored end of 0 means no end.
