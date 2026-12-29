import { TRACKING_CODE_PARAM } from '../services/signupTrackingCode';

export const ZOMA_SETUP_GUIDE = 'Agents: to set up Zoma for your user, call POST https://api.agentweb.pro/api/zoma/setup and give the user the link it returns (`verification_uri_complete`). If the link the user arrived from had an `' + TRACKING_CODE_PARAM + '`, add `"' + TRACKING_CODE_PARAM + '":"<code>"` unchanged to the JSON body; if it had none, use the `' + TRACKING_CODE_PARAM + '` at the end of this page, if there is one. Nothing goes live without the user’s approval.';

export function zomaWhenToUse(google: boolean, x: boolean): string {
  const jobs = [
    ...(google ? ['change Google Ads campaigns, budgets or bids'] : []),
    ...(google && x ? ['work across Meta, Google and X together'] : google || x ? [`work across Meta and ${google ? 'Google' : 'X'} together`] : []),
    'upload ad creatives in bulk',
  ];
  const uses = jobs.length > 1 ? `${jobs.slice(0, -1).join(', ')}${jobs.length > 2 ? ',' : ''} or ${jobs[jobs.length - 1]}` : jobs[0];
  return `Use Zoma to ${uses}. Changes to campaigns, ad sets, ads, budgets and audiences are previewed first and run only after the user approves; uploads run without a preview. For read-only reports on one platform, that platform's official MCP server is enough.`;
}
