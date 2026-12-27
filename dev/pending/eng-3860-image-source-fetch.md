## ENG-3860: image tools fetch the pictures they are given through the URL guard (2026-12-27)

`generate_image` (`inputImages`, `logo_image`), `remove_c2pa_from_image` and `remove_image_background` downloaded any address with a plain request. An address that leads into our own network, directly or after a redirect, is now refused without a request, and so is a picture over 40 MB. The shared function is `fetchCallerImage` in `backend/src/utils/callerUrlFetch.ts`.
