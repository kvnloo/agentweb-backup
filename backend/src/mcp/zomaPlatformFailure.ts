/**
 * ENG-3557: what the caller is told when an X, LinkedIn, Google or YouTube Ads call throws. These used to get Meta's
 * text ("before Meta answered ... report it rather than retrying"), which named the wrong platform and the wrong fix.
 * Only the platform, the HTTP status and the error's class are named; the error's own text can carry internals.
 */
import { XAdsApiError } from '../services/xAdsClient';
import { describeMetaError, metaErrorFields } from '../utils/metaErrorDetail';

const PLATFORMS: ReadonlyArray<{ tool: RegExp; label: string; readTool: string }> = [
  { tool: /^x_ads_/, label: 'X Ads', readTool: 'x_ads_read' },
  { tool: /^linkedin_ads_/, label: 'LinkedIn Ads', readTool: 'linkedin_ads_read' },
  { tool: /^youtube_ads_/, label: 'YouTube Ads', readTool: 'youtube_ads_read' },
  { tool: /^(google_ads_|call_google_ads_)/, label: 'Google Ads', readTool: 'google_ads_read' },
];

/** Cuts anything shaped like an access token out of text a platform sent back. */
export function redactPlatformText(text: string): string {
  return text
    .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
    .replace(/\bEAA[A-Za-z0-9]{20,}\b/g, '[redacted]')
    .replace(/\bya29\.[\w-]+/g, '[redacted]')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]')
    .trim()
    .slice(0, 600);
}

function httpStatus(error: any): number | undefined {
  const status = Number(error?.response?.status ?? error?.status);
  return Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined;
}

function whatHappened(label: string, error: unknown, status: number | undefined): string {
  if (error instanceof XAdsApiError && error.status === 0) return `${label} did not answer.`;
  if (status !== undefined && status >= 500) return `${label} had an error (HTTP ${status}).`;
  if (status !== undefined && status >= 400) {
    const reason = metaErrorFields(error) ? `: ${redactPlatformText(describeMetaError(error))}` : '';
    return `${label} refused the request (HTTP ${status})${reason}.`;
  }
  if (error instanceof XAdsApiError) return `${label} sent an answer Zoma could not read.`;
  return `The ${label} call failed${error instanceof Error && error.name ? ` (${error.name})` : ''}.`;
}

/** The message for a failed call to one of these platforms' tools; null for every other tool (Meta keeps its own text). */
export function zomaPlatformFailureMessage(error: unknown, toolName: string, args: any): string | null {
  const platform = PLATFORMS.find((p) => p.tool.test(toolName));
  if (!platform) return null;
  const status = httpStatus(error);
  const happened = whatHappened(platform.label, error, status);
  // Every write needs confirm=true to reach the platform, except the Google asset upload, which has no preview step.
  if (args?.confirm === true || args?.action === 'UPLOAD') {
    return `${happened} The change may have been made. Check with ${platform.readTool} before you try again, so nothing is done twice.`;
  }
  if (status === 401 || status === 403) return `${happened} Nothing was changed. Call zoma_status to check the ${platform.label} connection.`;
  const refused = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
  return `${happened} Nothing was changed. ${refused ? 'Correct the request before you try again.' : 'Try again in a minute. If it fails again, report it.'}`;
}
