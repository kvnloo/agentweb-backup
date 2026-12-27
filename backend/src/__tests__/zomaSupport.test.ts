import { zomaToolDefinitions } from '../mcp/zomaToolDefinitions';
import { runZomaTool } from '../mcp/zomaOnboarding';
import { fileProductFeedback } from '../services/productFeedbackFiling';
jest.mock('../services/productFeedbackFiling', () => ({ fileProductFeedback: jest.fn() }));
const name = 'zoma_support_ticket';
const call = (description: string, databricks = false) => runZomaTool(name as any, { description }, { userId: 'u', databricks }, { getUser: async () => ({ email: 'u@example.org' }) } as any);
it('advertises support and files under the authenticated account', async () => {
  expect(zomaToolDefinitions().some(t => t.name === name)).toBe(true);
  (fileProductFeedback as jest.Mock).mockResolvedValueOnce({ issueId: 'AGW-1' });
  await expect(call('Bearer token missing in task-management-workflow' + ' '.repeat(2000))).resolves.toMatchObject({ ticket_id: 'AGW-1' });
  expect(fileProductFeedback).toHaveBeenCalledWith(expect.objectContaining({ user: { userId: 'u', email: 'u@example.org' } }));
});
it('blocks secrets and empty reports', async () => {
  jest.clearAllMocks();
  for (const text of [' ', 'Bearer abc123456789', 'ghp_' + 'a'.repeat(36), 'xoxb-' + 'a'.repeat(30), 'eyJhbGciOiJI.eyJzdWIiOiIx.signature', 'x'.repeat(2001)]) await expect(call(text)).rejects.toThrow();
  expect(fileProductFeedback).not.toHaveBeenCalled();
});
it('files from Databricks too (stage 2 parity)', async () => {
  jest.clearAllMocks();
  (fileProductFeedback as jest.Mock).mockResolvedValueOnce({ issueId: 'AGW-2' });
  await expect(call('the report tool returned an empty table for last week', true)).resolves.toMatchObject({ ticket_id: 'AGW-2' });
});
