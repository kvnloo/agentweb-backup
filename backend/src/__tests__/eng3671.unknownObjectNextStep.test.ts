/** ENG-3671: Meta's text for an ID it can't load names "missing permissions", but the ID is a field the agent can correct. */
import { zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';
import { describeMetaError } from '../utils/metaErrorDetail';

const FIX_FIELD = 'correct the field they name';
const ON_META = 'Meta refused this for a permission on its side';
const SETUP = 'Call zoma_status: it returns the exact fix';

const unknown = (id: string, verb = 'get') =>
  `Unsupported ${verb} request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. ` +
  'Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api';
const graphError = (message: string, code: number, error_subcode?: number) =>
  describeMetaError({ structuredError: { message, type: 'GraphMethodException', code, error_subcode, fbtrace_id: 'AoYko6' } });

describe('ENG-3671: the next step after an ID that Meta cannot load', () => {
  it.each([
    ['the production answer for creative_id 1', `Meta refused this read: ${graphError(unknown('1'), 100, 33)}`],
    ['a refused change', `Meta refused the UPDATE: ${graphError(unknown('120250486178610173', 'post'), 100, 33)}. Nothing was changed.`],
    ['no code in the message', `Could not read ad sets from Meta: ${unknown('120250486178610173')}.`],
    ['an ID without quotes', unknown('1').replace(/'/g, '')],
  ])('says to correct the field: %s', (_name, message) => {
    const step = zomaErrorNextStep(message);
    expect(step).toContain(FIX_FIELD);
    expect(step).not.toContain(ON_META);
    expect(step).not.toContain(SETUP);
  });

  it('does the same for a failed result', () => {
    expect(zomaNextStep('meta_ads_read', { action: 'LIST' }, { success: false, message: unknown('1') })).toContain(FIX_FIELD);
  });

  it.each([
    ['with a code', `Could not read from Meta: ${graphError(unknown('act_1842363582956923'), 100, 33)}`],
    ['without a code', `Could not read the ad account from Meta: ${unknown('act_1842363582956923')}.`],
  ])('an ad account comes from the connection, so it stays a matter of access: %s', (_name, message) => {
    expect(zomaErrorNextStep(message)).toContain(ON_META);
  });

  it.each([
    ['a real permission refusal', graphError('(#10) Application does not have permission for this action', 10), ON_META],
    ['a page permission', graphError('Requires pages_manage_ads permission', 200), ON_META],
    ['Permissions error', 'Could not read ad sets from Meta: Permissions error.', ON_META],
    ['ads_management', '(#200) Requires ads_management permission', SETUP],
    ['an expired login', graphError('Error validating access token: Session has expired', 190, 463), SETUP],
  ])('keeps its next step: %s', (_name, message, expected) => {
    expect(zomaErrorNextStep(message)).toContain(expected);
  });
});
