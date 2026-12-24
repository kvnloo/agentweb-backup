## ENG-3648: customer-list phones are normalized the way Meta matches them (2026-12-24)

- `normalizePhone` (Zoma custom audiences) drops an extension and the `(0)` in `+44 (0)20 7946 0958`. The zero stays for Italy and the few other countries where it is part of the number.
- A number with a single leading 0 and no `+` or `00` has no country code. It is now counted as invalid instead of being hashed and sent, and the preview says phones need the country code.
