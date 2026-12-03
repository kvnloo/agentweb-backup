/**
 * ENG-2840: a page with unpublished edits sits in `draft` (or `failed`, after a deploy that did not build) while its previous version is
 * still live. Creating a page under the same name does not see that address as taken and writes over the live page, with no publish
 * involved. Refused for an outside agent; Emma's own calls are not affected.
 */
export async function assertNotCreatingOverLivePage(pageName: unknown, context: any): Promise<void> {
  if (context?.externalMcp !== true || typeof pageName !== 'string' || !pageName) return;
  const { buildPageSlug, listLandingPages } = await import('../../services/v0Service');
  const slug = buildPageSlug(pageName);
  // A page that is deployed, or still being built, is reused by the route instead of overwritten.
  const taken = (await listLandingPages(context.userId))
    .find((page) => page.slug === slug && (page.status === 'draft' || page.status === 'failed') && !!page.deployedUrl);
  if (!taken) return;
  throw new Error(`The page was not created: "${taken.name}" (page id ${taken.id}) is live at that address and has changes that are not published, so creating it again would replace the live page. Choose another name. Nothing was changed.`);
}
