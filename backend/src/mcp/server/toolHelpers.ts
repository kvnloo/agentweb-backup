/**
 * Shared helpers for MCP tool registrations.
 *
 * Extracted from apiTools.ts (unchanged behaviour) so the workflow-tool layer
 * in workflowTools.ts can reuse them rather than keeping a second copy that
 * drifts.
 */

/** Narrow a tool execution context down to the identity mcpFetch needs. */
export function ctx(context: any) {
  return {
    userId: context?.userId,
    agentUserId: context?.agentUserId,
    isDelegatedAccess: context?.isDelegatedAccess,
    // ENG-827 (Greptile, security): a publishing tool that reaches its platform
    // through a REST self-call checks consent HERE, then hands off — and the slow,
    // irreversible part (video upload, Instagram container) runs on the far side of
    // that boundary, where the in-process re-check hook cannot follow. Identity alone
    // does not let the route rebuild it; the guard is keyed on the SESSION, because
    // that is what carries the run's admission scope. So the session crosses too.
    sessionId: context?.sessionId,
    // ENG-2816 (step 3): the restriction the calling principal runs under (a share-link visitor, or a scheduled run of a schedule a
    // visitor wrote). A visitor acts under the OWNER's userId, so the self-call token below would otherwise read as the owner's
    // own; mcpFetch signs this into the token as a claim, and the route on the far side learns who is really writing. Copied here
    // because this whitelist is the one place a tool's context becomes a self-call's: a field left out of it is a claim lost.
    restrictionProfile: context?.restrictionProfile,
    // ENG-2840: an outside publish names its API key to the route, which reads it again before the live write.
    outsidePublishKeyId: context?.outsidePublishKeyId,
  };
}

/**
 * ENG-2840: `ctx()` for a tool that builds a landing page. It also says whether the caller is an outside agent, which the create routes
 * read so such a caller cannot build over a live page. Every tool that calls a route that builds a page must use it.
 */
export function pageBuildCtx(context: any) {
  return { ...ctx(context), externalMcp: context?.externalMcp };
}

/** Wrap a value as an MCP text content result. */
export function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

/** The answer of a tool whose first step made something (a page, an article, a session) before a later step failed: names it, and is a failed call. */
export function unconfirmedResult(made: object, error: unknown) {
  return { ...jsonResult({ status: 'unconfirmed', ...made, error: (error as Error).message }), isError: true };
}

// ENG-1801: moved from apiTools.ts so emma/tools.ts's Meta Ads tools can share
// the identical admin-scoping param name/contract instead of keeping a second
// copy that drifts (same reasoning as ctx/jsonResult above).
export const CLIENT_ID_SCHEMA_PROPERTY = {
  type: 'string' as const,
  description:
    "Admin-only. Scope this call to a specific client's account instead of the caller's own — accepts the client's email or userId. Non-admin callers are rejected.",
};
