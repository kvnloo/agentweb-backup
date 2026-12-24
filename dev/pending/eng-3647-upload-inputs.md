## ENG-3647: Zoma uploads accept a link with a stray % and a file name without Latin letters (2026-12-24)

- A public media link such as `https://cdn.example.com/50%off.png` no longer ends in an internal error. `stagedKeyFromUrl` compares a path it can't decode as written. Meta, Google Ads and X Ads media share this check.
- `zoma_prepare_upload` accepts `图片.png` and stores it as `file.png`; before, it said the name had no image extension.
- A link with a stray `%` into our own storage gets the usual refusals.
