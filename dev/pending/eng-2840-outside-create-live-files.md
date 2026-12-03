## ENG-2840: a page created by an outside agent must find its folder empty on the live branch (2026-12-03)

**Why.** A sub-page is committed straight to the live branch at `app/<slug>/`. The refusal added with the publish scope looks at page
records, and a repository can hold files no record knows of (a route that came with the site's first generation, or added by hand). Page
creation needs no publish scope, so an outside agent could replace such files.

**What.** For outside callers only: before anything is recorded or generated, and again right before the commit, `app/<slug>` must not
exist on the live branch. Anything but a clear "not found" refuses. A name that yields an empty slug is refused too.

**A refusal after generation keeps no page.** A failed record would keep the address: `getDeploymentStatus` reads a failed page as
deployed once its URL answers, and deleting it removes `app/<slug>/`, which here is not its own. So the record is archived, the repository
is not touched, and the v0 chat is freed (otherwise a later in-product build of the name would commit the outside agent's page).

**Behaviour changes (outside agents only).** A build that committed and then failed leaves its folder behind, so a retry under the same
name is refused; choose another name. A GitHub error that stays through three looks, or a platform GitHub
token that cannot be read, refuses the build (502). In-product creation is
unchanged.

**Not covered.** The folder is looked at, not the address (a catch-all route can answer it today). Shared files the platform writes during
a sub-page build. Pages Emma builds inside a turn an outside key started carry no outside mark.
