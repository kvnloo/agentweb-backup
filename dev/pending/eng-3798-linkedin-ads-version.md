## ENG-3798: LinkedIn Ads calls use API version 202609 (2026-12-26)

LinkedIn removes 202603 on 2027-03-16 and does not move old calls to a newer version. All LinkedIn Ads calls now use 202609, which works until 2027-09-15. Before going to 202610 or later, check the creative reads: a creative's content can come back in new fields next to `content.reference`. LinkedIn posting has its own version in `linkedInService.ts`.
