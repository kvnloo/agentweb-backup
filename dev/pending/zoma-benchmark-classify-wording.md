## Zoma industry benchmark definition says the website is not visited (2026-12-16)

- `zoma_industry_benchmark` is annotated closed-world (`openWorldHint: false`, `toolkitToolAnnotations.ts`): it reads only the
  connected account's own ad creatives from Meta. Its definition said the industry is "classified from the ads' destination
  website", which reads as if Zoma browses that site. OpenAI's ChatGPT app scan flagged the tool for human review.
- The definition now says classification uses the destination links and text of the account's own ads, the website itself is
  not visited, and one AI model call sees up to five short pieces of ad text and the link. This matches
  `classifyFromAdDestinations` / `classifyIndustryWithLlm` and the zomamcp.com privacy notice ("AI model for industry benchmarks").
- If classification ever starts fetching the website, switch the annotation to open-world and update this wording and the privacy notice together.
