## ENG-3700: a Meta list without a list in the answer says so (2026-12-24)

Campaign, ad set, ad, creative and audience lists answered "Cannot read properties of undefined" when Meta's JSON had no `data`
list. `markUnreadableMetaAnswer` now also recognises the SDK's row reader, so they say "Meta's answer could not be read" like
other reads (ENG-3659).
