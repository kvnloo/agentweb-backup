/**
 * RFC 9728 `WWW-Authenticate` challenge shared by every OAuth-protected MCP resource.
 *
 * `resource_metadata` points at the path-specific protected-resource metadata document
 * (`/.well-known/oauth-protected-resource<resourcePath>`), whose `resource` field must equal
 * the URL the client connected to. MCP clients (Claude Code, Codex) reject metadata whose
 * resource does not match, so each resource gets its own document.
 */
import { AI_SOURCE_PARAM, CHOICE_PARAM, TRACKING_CODE_PARAM } from '../../services/signupTrackingCode';
import { AD_VISIT_PARAM } from '../../services/zomaAdVisitId';

export const MCP_RESOURCE_PATH = '/mcp';
export const META_TOOLKIT_MCP_RESOURCE_PATH = '/api/meta-toolkit/mcp';

/**
 * Append an attribution `ref` (ENG-2906) as the only query parameter. Callers pass a value
 * already validated against /^[a-z0-9_-]{1,64}$/; it is still URI-encoded so no caller can ever
 * break out of the quoted challenge parameter.
 */
export function withRef(url: string, ref: string | undefined, trackingCode?: string, adVisitId?: string, aiSource?: string, choice?: string): string {
  const query = [
    ...(ref ? [`ref=${encodeURIComponent(ref)}`] : []),
    // ENG-3489: the sign-up tracking code rides the same way. Callers pass a value already
    // shape-checked by safeTrackingCode; it is still URI-encoded.
    ...(trackingCode ? [`${TRACKING_CODE_PARAM}=${encodeURIComponent(trackingCode)}`] : []),
    // The ad visitor ID, already checked by safeAdVisitId.
    ...(adVisitId ? [`${AD_VISIT_PARAM}=${encodeURIComponent(adVisitId)}`] : []),
    // The AI product that sent the visitor, already checked by safeAiSource.
    ...(aiSource ? [`${AI_SOURCE_PARAM}=${encodeURIComponent(aiSource)}`] : []),
    // Who picked the product, already checked by safeChoice.
    ...(choice ? [`${CHOICE_PARAM}=${encodeURIComponent(choice)}`] : []),
  ];
  return query.length ? `${url}?${query.join('&')}` : url;
}

export function buildMcpAuthChallenge(baseUrl: string, error?: string, resourcePath: string = MCP_RESOURCE_PATH, ref?: string, trackingCode?: string, adVisitId?: string, aiSource?: string, choice?: string): string {
  const params = [
    `resource_metadata="${withRef(`${baseUrl}/.well-known/oauth-protected-resource${resourcePath}`, ref, trackingCode, adVisitId, aiSource, choice)}"`,
    `scope="mcp:tools"`,
  ];
  if (error) params.push(`error="${error}"`);
  return `Bearer ${params.join(", ")}`;
}

export function getBackendUrl(): string {
  return process.env.BACKEND_URL || 'https://api.agentweb.pro';
}
