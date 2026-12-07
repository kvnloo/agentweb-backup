## ENG-2840: landing page file paths are checked and encoded before they reach a GitHub URL (2026-12-03)

**Why.** A file path a caller names is put into a GitHub URL signed with the organisation token. The HTTP client's URL parser reads more
as structure than the old check assumed, so such a request was not confined to the page's own repository.

**Rule.** A file path becomes part of a GitHub URL only through `utils/repoFilePath.ts`: `isSafeRepoFilePath` accepts a caller's path,
`encodeRepoFilePath` builds the URL. This includes file names read back from a repository, because its owner chooses them. Do not rely on
looking for `..` in the raw string. (`sessionTrackingService` has its own check and encoding; branch names and commit ids are validated
separately.)

**Behaviour changes.** github-edit, update-files, file-content and file-at-commit refuse, with an explanation, paths with `%`,
backslashes, control characters, `.` or empty parts, a leading slash, a space at either end or more than 1024 characters, and anything
under `.github/` in any letter case. Catch-all route folders such as `app/[...slug]/` are now accepted (the old check refused them by
accident), by the one-file history filter too. A file whose name holds a literal `%` can be listed but not read or written through these
routes. The coding agent tidies `./`, leading slashes and backslashes before it reads, and refuses to stage a delete of a path the routes
would refuse (staged, it would block every later commit of the session).

`read_landing_page_file`, `edit_landing_page_file` and `update_landing_page_files` rewrite `./x`, `/x` and backslash spellings to the
plain path before they call the routes, which judge the result; a direct route call must send the plain path itself.
