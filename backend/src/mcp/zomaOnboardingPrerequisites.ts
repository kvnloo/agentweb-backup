/**
 * ENG-3329 (child of ENG-2883): Zoma fresh-account onboarding prerequisites.
 *
 * Pure: aggregate the per-platform connection preflight (ENG-3326) into one
 * onboarding verdict for a new account, adding the Meta Facebook Page
 * prerequisite. A fresh account with no tokens completes onboarding with an
 * actionable list of prerequisites; it never throws and never reports ready
 * when nothing usable is connected.
 */
import {
  preflightAdPlatformConnection,
  type AdPlatform,
  type ConnectionPreflightReason,
} from './zomaPlatformConnectionPreflight';

export type OnboardingPrerequisiteReason = ConnectionPreflightReason | 'missing_page';

export interface OnboardingPrerequisite {
  platform: AdPlatform;
  reason: OnboardingPrerequisiteReason;
  remediation: string;
  missingScopes?: string[];
}

export interface OnboardingStatus {
  /** Onboarding itself always completes; this says whether any platform can launch ads. */
  onboardingComplete: true;
  canLaunchAds: boolean;
  readyPlatforms: AdPlatform[];
  prerequisites: OnboardingPrerequisite[];
}

const PLATFORMS: AdPlatform[] = ['meta', 'google', 'x'];
const PAGE_KEYS = ['page_id', 'facebook_page_id'];

function metaHasPage(accounts: unknown[]): boolean {
  return accounts.some((r) => {
    if (!r || typeof r !== 'object') return false;
    const row = r as { platform?: unknown; config?: unknown };
    if (row.platform !== 'meta' || !row.config || typeof row.config !== 'object') return false;
    const config = row.config as Record<string, unknown>;
    if (PAGE_KEYS.some((k) => typeof config[k] === 'string' && (config[k] as string).trim() !== '')) return true;
    return Array.isArray(config.pages) && config.pages.length > 0;
  });
}

export function evaluateZomaOnboarding(accounts: unknown, now: number = Date.now()): OnboardingStatus {
  const rows = Array.isArray(accounts) ? accounts : [];
  const readyPlatforms: AdPlatform[] = [];
  const prerequisites: OnboardingPrerequisite[] = [];

  for (const platform of PLATFORMS) {
    const r = preflightAdPlatformConnection(platform, Array.isArray(accounts) ? accounts : [], now);
    if (!r.ok) {
      prerequisites.push({
        platform,
        reason: r.reason,
        remediation: r.remediation,
        ...(r.missingScopes ? { missingScopes: r.missingScopes } : {}),
      });
      continue;
    }
    if (platform === 'meta' && !metaHasPage(rows)) {
      prerequisites.push({
        platform,
        reason: 'missing_page',
        remediation: 'Your Meta ad account is connected but no Facebook Page is selected. Select a Page, then retry.',
      });
      continue;
    }
    readyPlatforms.push(platform);
  }

  return { onboardingComplete: true, canLaunchAds: readyPlatforms.length > 0, readyPlatforms, prerequisites };
}
