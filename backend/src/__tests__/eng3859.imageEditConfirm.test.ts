/**
 * ENG-3859: generate_image over MCP. An edit (input_images) asks first and runs with confirm: true. The tool's call goes through the
 * real route and the real confirmation check; only the image service behind it is a double.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-123', email: 'test@example.com', isAdmin: false };
    next();
  },
  AuthenticatedRequest: jest.fn(),
}));
jest.mock('../services/tokenUsageService', () => ({
  checkTokenUsage: jest.fn().mockResolvedValue({ allowed: true, warning: false, used: 0, allowance: null, bonus: 0, effectiveAllowance: null, percentUsed: 0, month: '2026-12' }),
}));
const mockCreate = jest.fn();
jest.mock('../services/imageGeneration', () => ({
  ...jest.requireActual('../services/imageGeneration'),
  imageService: { isAvailable: jest.fn(async () => true), generateImage: (...args: any[]) => mockCreate(...args) },
}));
jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    generateImage: (...args: any[]) => jest.requireActual('../emma/impl/mediaVideo').generateImage(...args, ...Array(13 - args.length).fill(undefined), jest.fn(), jest.fn()),
  },
}));
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));

import emmaApiRoutes from '../routes/emmaApi';
import { mcpFetch } from '../mcp/server/httpClient';
import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';

const app = express();
app.use(express.json());
app.use('/api/emma', emmaApiRoutes);

const edit = { prompt: 'make the background blue', filename: 'x.png', category: 'organic_post', image_model: 'gemini-3-pro-image', input_images: ['https://example.com/a.png'] };
const run = async (args: Record<string, unknown>) =>
  JSON.parse(((await mcpToolRegistry.execute('generate_image', args, { userId: 'user-123', agentUserId: 'user-123' })) as any).content[0].text);

beforeEach(() => {
  mockCreate.mockReset();
  // A failed result ends the call before anything is stored.
  mockCreate.mockResolvedValue({ success: false, error: 'reached the image service', errorClass: 'invalid_args' });
  (mcpFetch as jest.Mock).mockImplementation(async ({ path, body }: any) => (await request(app).post(path).send(body)).body);
});

describe('generate_image over MCP (ENG-3859)', () => {
  it.each([[undefined], [false], ['true'], [1], [null]])('an edit with confirm %p asks first and makes nothing', async (confirm) => {
    expect(await run({ ...edit, confirm })).toMatchObject({ requiresConfirmation: true, awaitingUserConfirmation: true });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('an edit with confirm true reaches the image service with the source image', async () => {
    const answer = await run({ ...edit, confirm: true });
    expect(answer.requiresConfirmation).toBeUndefined();
    expect(answer.error).toBe('reached the image service');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ inputImages: edit.input_images, prompt: edit.prompt });
  });

  it('a new image needs no confirmation, and the stated default size is the one that is sent', async () => {
    const { input_images: _, ...create } = edit;
    await run(create);
    const { properties } = mcpToolRegistry.getTool('generate_image')!.definition.inputSchema;
    expect(mockCreate.mock.calls[0][0].size).toBe(properties.size.default);
    expect(properties.confirm.type).toBe('boolean');
  });
});
