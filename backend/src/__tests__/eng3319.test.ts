import { validateRemyPilotConfig as validate } from '../services/remyPilotConfig';

const input = { channelId: ' C1 ', orgId: 'O1', postApprovalAllowedActions: ['weekly_digest'] };
test('binds one channel and org without enabling approval by default', () => {
  expect(validate(input)).toEqual({ valid: true, config: { ...input, channelId: 'C1', postApprovalEnabled: false } });
});
for (const raw of [null, {}, 2, { ...input, channelId: '*' }, { ...input, orgId: 'o*' },
  { ...input, orgId: ' ' }, { ...input, postApprovalEnabled: 'true' },
  { ...input, postApprovalAllowedActions: ['refund'] }, { ...input, postApprovalAllowedActions: undefined }]) {
  test(`rejects ${JSON.stringify(raw)}`, () => {
    expect(validate(raw)).toMatchObject({ valid: false, errors: expect.arrayContaining([expect.objectContaining({ code: expect.any(String) })]) });
  });
}
