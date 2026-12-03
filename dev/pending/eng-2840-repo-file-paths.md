## ENG-2840: caller text that goes into GitHub and Vercel URLs is checked first (2026-12-03)

**Why.** Some values a caller names are put into a URL signed with a platform credential: a file path into a GitHub URL (organisation
token), an environment variable id and a main domain into Vercel URLs (team token). The HTTP client's URL parser reads more as structure
than the old checks assumed, so such a request was not confined to the caller's own repository or project.

**Rules.**
- A file path becomes part of a GitHub URL only through `utils/repoFilePath.ts`: `isSafeRepoFilePath` accepts a caller's path,
  `encodeRepoFilePath` builds the URL. This includes file names read back from a repository, because its owner chooses them. Do not rely on
  looking for `..` in the raw string. (`sessionTrackingService` has its own check and encoding; branch names and commit ids are validated
  separately.)
- An id or domain a caller names is checked against what the caller's own project lists before it is used, and goes into a Vercel URL
  through `utils/urlPathSegment.ts`.

**Behaviour changes.**
- github-edit, update-files, file-content and file-at-commit refuse, with an explanation, paths with `%`, backslashes, control characters,
  `.` or empty parts, a leading slash, a space at either end or more than 1024 characters, and anything under `.github/` in any letter
  case. Catch-all route folders such as `app/[...slug]/` are now accepted (the old check refused them by accident), by the one-file
  history filter too. A file whose name holds a literal `%` can be listed but not read or written through these routes. The coding agent
  tidies `./`, leading slashes and backslashes before it reads, and refuses to stage a delete of a path the routes would refuse (staged,
  it would block every later commit of the session).
- Saving integrations with a removal that names an environment variable id the project does not list answers 400 and writes nothing.
- Removing a page subdomain needs a main domain attached to the page's project (403 otherwise), as setting one already did. A page left
  with a prefix after its main domain was removed needs that domain attached again first.
