/**
 * ENG-3975: from Databricks, an unused spend setting sent as null asked for a browser approval that the same edit without it
 * doesn't need. The settings come from the tools' own schemas, so the list in zomaDatabricksApproval.ts can't fall behind.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));

import { getGoogleToolkitManifest } from '../googleToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../linkedInAdsToolkitManifest';
import { getXAdsToolkitManifest } from '../xAdsToolkitManifest';
import { databricksApprovalMissing, needsDatabricksApproval } from '../zomaDatabricksApproval';
import { SPEND_FIELD } from '../zomaSpendDirection';
import { withoutNullSettings } from '../zomaWriteGuard';

const RENAME: Record<string, Record<string, unknown>> = {
  google_ads_write: { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: 'customers/1/campaigns/2', name: 'New' },
  x_ads_write: { entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l1', name: 'New' },
  linkedin_ads_write: { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '81123', name: 'New' },
};
const LISTED: any[] = [...getGoogleToolkitManifest(), ...getXAdsToolkitManifest(true), ...getLinkedInAdsToolkitManifest(true)];
const listed = (tool: string) => LISTED.filter((t) => t.name === tool);
const spendSettings = (tool: string) => Object.keys(listed(tool)[0].inputSchema.properties).filter((k) => SPEND_FIELD.test(k));
const missing = (tool: string, args: object) => databricksApprovalMissing('u1', tool, { ...args, confirm: true, preview_token: 'v1.1.x' }, undefined, { secret: () => 's' });
const CASES = Object.keys(RENAME).flatMap((tool) => spendSettings(tool).map((setting) => [tool, setting] as const));

it.each(CASES)('%s, %s: null needs an approval only if the tool still gets it, a value always does', (tool, setting) => {
  const args = { ...RENAME[tool], [setting]: null };
  // The arguments as the tool's own gateway reads them.
  const reachesTool = setting in withoutNullSettings(args, listed(tool), tool === 'linkedin_ads_write' ? ['end_time'] : []);
  expect(reachesTool).toBe(tool === 'linkedin_ads_write' && setting === 'end_time');
  expect(needsDatabricksApproval(tool, args)).toBe(reachesTool);
  expect(missing(tool, args)).toBe(reachesTool);
  for (const value of [5, 0, '', false, 'null', undefined, [], {}]) {
    expect(needsDatabricksApproval(tool, { ...RENAME[tool], [setting]: value })).toBe(true);
    expect(missing(tool, { ...RENAME[tool], [setting]: value })).toBe(true);
  }
});

it.each(Object.keys(RENAME))('%s: a null next to a real spend change, an activation or an unknown name changes nothing', (tool) => {
  const nulls = Object.fromEntries(spendSettings(tool).map((s) => [s, null]));
  const [first] = spendSettings(tool);
  expect(needsDatabricksApproval(tool, { ...RENAME[tool], ...nulls, [first]: 5 })).toBe(true);
  expect(needsDatabricksApproval(tool, { ...RENAME[tool], ...nulls, ...(tool === 'google_ads_write' ? { status: 'ENABLED' } : { action: 'ACTIVATE' }) })).toBe(true);
  expect(needsDatabricksApproval(tool, { ...RENAME[tool], monthly_budget: null })).toBe(true);
  expect(needsDatabricksApproval(tool, { ...RENAME[tool], Daily_Budget: null })).toBe(true);
});
