## ENG-3928: Emma's LinkedIn Ads tools fail when LinkedIn's answer can't be read (2026-12-28)

When LinkedIn answered 200 without a list (an empty body, an HTML page), `call_linkedin_marketing_api` returned an empty list, so Emma could tell a customer they have no campaigns. `linkedInElements` in `emma/impl/adsApis.ts` now treats such an answer as a failed read, with the error each read already had. It covers the six lists, ESTIMATE_REACH, the insights read, and the read routes that use the same functions. A real empty list is still an empty answer.
