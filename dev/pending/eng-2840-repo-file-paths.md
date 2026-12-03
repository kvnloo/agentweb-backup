## ENG-2840: landing page file paths are checked and encoded before they reach GitHub (2026-12-03)

**Why.** A file path named by a caller is put into a GitHub API URL signed with the organisation token. The old check did not hold for
how the HTTP client reads a URL, so such a request was not confined to the page's own repository.

**Rule.** Any value that becomes part of a GitHub URL path goes through `utils/repoFilePath.ts`: `isSafeRepoFilePath` to accept a caller's
path, `encodeRepoFilePath` to build the URL. This includes file names read back from a repository, because its owner chooses them. Do not
rely on looking for `..` in the raw string.

**Behaviour change.** On github-edit, update-files, file-content and file-at-commit, paths with `%`, backslashes, control characters,
`.` or empty parts or a leading slash are refused with an explanation. Catch-all route folders such as `app/[...slug]/` are now accepted
(the old check refused them by accident).
