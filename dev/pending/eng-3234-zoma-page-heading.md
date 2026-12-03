## ENG-3234: Zoma page titles stay smaller than the logo (2026-12-03)

- Zoma browser pages (`ZOMA_PAGE_CSS` in `services/zomaBrandKit.ts`): the title is now 1.35rem, under the 1.55rem ZOMA wordmark; it was 1.65rem and outweighed the logo on phones.
- Full measurement report page: the title is now 21px, under the 22px wordmark in its header band (was 28px).
- CSS only. The same change for the portal's Zoma screens is customer-portal#1353.
- Zoma emails (`ZOMA_EMAIL_STYLE.heading`): the title is now 20px (was 24px), below the ZOMA logo.
