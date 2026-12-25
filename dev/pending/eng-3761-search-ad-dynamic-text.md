## ENG-3761: a responsive search ad's dynamic text counts as the text shown, not the tag (2026-12-25)

`google_ads_write` counted `{KeyWord:default}` letter by letter, so `Buy {KeyWord:Dark Chocolate Bars}` (23 characters when shown) was refused as 33. `searchAdChars` in `googleToolkitWrites.ts` now counts the default text of a keyword, location or customizer tag, and 8 characters for a countdown, as Google documents. Only responsive search ads use it; a tag in any other form still counts in full. Not tried on a live Google account.
