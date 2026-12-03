## ENG-2840: a page created by an outside agent must find its folder empty on the live branch (2026-12-03)

**Why.** A sub-page is committed straight to the live branch at `app/<slug>/`. The refusal added with the publish scope looks at page
records, and a repository can hold files no record knows of (a route that came with the site's first generation, or added by hand). Page
creation needs no publish scope, so an outside agent could replace such files.

**What.** For outside callers only: before anything is recorded or generated, and again right before the commit, `app/<slug>` must not
exist on the live branch. Anything but a clear "not found" refuses. A name that yields an empty slug is refused too.

**Behaviour changes (outside agents only).** A build that committed and then failed leaves its folder behind, so a retry under the same
name is refused; choose another name. A GitHub error during the look refuses the build (502). In-product creation is unchanged.
