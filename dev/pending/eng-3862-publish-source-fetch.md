## ENG-3862: publishing fetches the addresses it is given through the URL guard (2026-12-27)

Publishing and repairing a blog article, the WordPress and Webflow picture steps, a YouTube post and the thumbnail of a LinkedIn link post downloaded any address with a plain request. They now use `backend/src/utils/callerUrlFetch.ts`: an address that leads into our own network, directly or after a redirect, is refused without a request. A YouTube video may be up to 1 GB and take up to 10 minutes to download; there was no limit before.
