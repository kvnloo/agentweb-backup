## ENG-2840: removal requests stay inside the caller's own Vercel project and domains (2026-12-04)

**Why.** An environment variable id and a main domain that a caller names are put into Vercel URLs signed with the team token. The HTTP
client's URL parser reads more as structure than the old code assumed, so such a request was not confined to the caller's own project.
(File paths into GitHub URLs are covered by the landing page file path note.)

**Rule.** An id or domain a caller names is checked against what the caller's own project lists before it is used, and goes into a Vercel
URL through `utils/urlPathSegment.ts`.

**Behaviour changes.**
- Saving integrations with a removal that names an environment variable id the project does not list answers 400 and writes nothing.
- Removing a page subdomain needs a main domain attached to the page's project (403 otherwise), as setting one already did. A page left
  with a prefix after its main domain was removed needs that domain attached again first. A page record with a prefix and no Vercel project
  answers 400.
