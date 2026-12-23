/**
 * ENG-3594: a change refused because the object is deleted, archived, removed or has ended gets a next step that says not
 * to retry. It used to get "Fix what the error above names, then retry once.", which repeats the same refusal.
 * The messages are copied from the Meta, Google, YouTube and LinkedIn write code.
 */
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

const GENERAL = zomaErrorNextStep('Campaign 123 not found.');
const GONE = 'Do not retry this change. Tell the user what the message above says, and offer to use a different one or create a new one.';

const LINKEDIN_ENDED = ['ARCHIVED', 'CANCELED', 'COMPLETED', 'REMOVED', 'PENDING_DELETION'];

describe('ENG-3594 zomaErrorNextStep for objects that are gone', () => {
  it.each([
    'AD "Spring sale" (5) is deleted and cannot be changed. Nothing was sent to Meta.',
    'CAMPAIGN 5 is deleted and cannot be changed. Nothing was sent to Meta.',
    'AD "Spring sale" (5) is archived. Meta only allows renaming or deleting it. Nothing was sent to Meta.',
    'CAMPAIGN "Spring sale" (id 5, status DELETED, effective DELETED) is deleted and cannot be copied.',
    'AD_SET (id 5, status DELETED) is deleted and cannot be archived.',
    'This budget (or the campaign or ad group it belongs to) is removed in Google Ads and cannot be changed. Nothing was sent.',
    ...LINKEDIN_ENDED.flatMap((status) => [
      `The campaign "Spring sale" (id 5) is ${status} and cannot be activated. Nothing was sent.`,
      `The creative 5 is ${status} and cannot be paused. Nothing was sent.`,
      `The campaign group "Spring sale" (id 5) is ${status} and cannot be edited. Nothing was sent.`,
      `Campaign group 5 is ${status}, so no campaign can be added to it. Nothing was sent.`,
      `Campaign 5 is ${status}, so no creative can be added to it. Nothing was sent.`,
    ]),
  ])('"%s"', (message) => {
    expect(zomaErrorNextStep(message)).toBe(GONE);
    expect(zomaErrorNextStep(message, { databricks: true })).toBe(GONE);
  });

  it.each(['PREVIEW', 'Sign in for free', 'No payment method', 'Expired offers'])('an object named "%s" does not change it', (name) => {
    expect(zomaErrorNextStep(`AD "${name}" (5) is deleted and cannot be changed. Nothing was sent to Meta.`)).toBe(GONE);
  });

  it.each([
    // There is something to fix: another conversion, id or status.
    'Custom conversion 900 ("Lead") is archived, so it receives no events. Pick an active conversion. Nothing was sent to Meta.',
    'line item 8u94t was not found on X Ads account 18ce54. Nothing was sent.',
    'The campaign "Spring sale" (id 5) is already PAUSED. Nothing was sent.',
    // The object's name is not the reason for the refusal.
    'The campaign "is removed in Google Ads and cannot be changed. Nothing was sent." (id 5) is already PAUSED. Nothing was sent.',
  ])('other refusals keep the general step: "%s"', (message) => {
    expect(zomaErrorNextStep(message)).toBe(GENERAL);
  });
});
