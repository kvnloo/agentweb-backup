## Zoma zoma_status description matches its annotations (2026-12-16)

- `zoma_status` is annotated `readOnlyHint: false` (it saves the ads_experience answer on the user record via
  `defaultAdsExperienceStore`) and `openWorldHint: true` (it hands out Stripe and ad-platform connect links,
  `toolkitToolAnnotations.ts`). Its description only said it "Checks the user's Zoma setup", which reads read-only.
- OpenAI's ChatGPT app scan flagged it for human review. The two other flagged tools cleared on rescan once their
  wording matched their annotations (#4531 meta_ads_write, #4535 zoma_industry_benchmark).
- The description now adds that the link is a Zoma, ad platform or Stripe page and that ads_experience is saved to the
  user's Zoma account. The ENG-3195 payment wording is unchanged.
