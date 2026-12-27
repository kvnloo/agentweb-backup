## ENG-3863: brand logo and Meta ad picture downloads go through the URL guard (2026-12-27)

The download and the check of a brand logo, and the picture of an ad created from the portal (`/api/meta/create-ad` and `/api/meta/v2`), used a plain request. They now use `fetchCallerImage`: an address that leads into our own network, directly or after a redirect, is refused without a request. `fetchCallerImage` also decodes inline `data:` pictures now, so its callers no longer do that themselves. `/api/meta/create-ad` no longer uploads the error page of a picture that is gone.
