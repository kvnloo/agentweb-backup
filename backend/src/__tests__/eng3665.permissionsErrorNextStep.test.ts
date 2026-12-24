/** ENG-3665: "Permissions error" (Meta's text for code 200) is a permission on Meta's side, which zoma_status cannot fix. */
import { zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';

const ON_META = 'Meta refused this for a permission on its side';
const SETUP = 'Call zoma_status: it returns the exact fix';

describe('ENG-3665: the next step after "Permissions error"', () => {
  it.each([
    'Could not read the ad account from Meta: Permissions error.',
    'Could not read ad sets from Meta: Permissions error.',
    'Could not read from Meta: Permissions error.',
    'Could not read from Meta: Permissions error. Confirm the connected user has the right role on the ad account, page, or business. Nothing was changed.',
    'Could not read catalogs from Meta: Permissions error.',
    'Could not list custom audiences: Permissions error',
  ])('a refused read names who can grant it: %s', (message) => {
    expect(zomaErrorNextStep(message)).toContain(ON_META);
  });

  it.each(['Permissions error', 'Campaigns API Error: Permissions error', 'Meta API Error: Permissions error'])('so does a failed result: %s', (message) => {
    expect(zomaNextStep('meta_ads_read', { action: 'LIST' }, { success: false, message })).toContain(ON_META);
  });

  it.each([
    'Permissions error: ads_management is required',
    'Permissions error: ads_read is required',
    'Could not read from Meta: Error validating access token.',
    'This connection does not have permission to manage ads. Reconnect Meta.',
  ])('zoma_status still handles what it can fix: %s', (message) => {
    expect(zomaErrorNextStep(message)).toContain(SETUP);
  });
});
