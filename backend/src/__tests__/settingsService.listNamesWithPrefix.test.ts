/**
 * SettingsService.listSettingNamesWithPrefix: a filtered scan that projects only the row NAME, so a caller (the reply digest's daily re-derive) never loads
 * another setting's value (credentials included) into memory. Every page is read.
 */
describe('SettingsService.listSettingNamesWithPrefix', () => {
  let settingsService: any;
  const mockScan = jest.fn();

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('aws-sdk', () => ({ DynamoDB: { DocumentClient: jest.fn(() => ({ scan: mockScan })) } }));
    settingsService = require('../services/settingsService').settingsService;
  });

  it('filters on the prefix, projects the name only, and follows every page', async () => {
    mockScan
      .mockReturnValueOnce({ promise: async () => ({ Items: [{ settingName: 'reply_digest:org:o1' }], LastEvaluatedKey: { settingName: 'x' } }) })
      .mockReturnValueOnce({ promise: async () => ({ Items: [{ settingName: 'reply_digest:user:u1' }, { settingName: 42 }] }) });
    await expect(settingsService.listSettingNamesWithPrefix('reply_digest:')).resolves.toEqual(['reply_digest:org:o1', 'reply_digest:user:u1']);
    const first = mockScan.mock.calls[0][0];
    expect(first.FilterExpression).toBe('begins_with(settingName, :p)');
    expect(first.ProjectionExpression).toBe('settingName');
    expect(first.ExpressionAttributeValues).toEqual({ ':p': 'reply_digest:' });
    expect(mockScan.mock.calls[1][0].ExclusiveStartKey).toEqual({ settingName: 'x' });
  });
});
