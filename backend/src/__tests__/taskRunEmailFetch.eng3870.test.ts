/**
 * ENG-3870: the email of a task run, and the prompt of a task that is run again, never carry the answer of an address inside our own
 * network. DNS and the HTTP client are mocked; the guard is real.
 */
import express from 'express';
import request from 'supertest';

const mockGet = jest.fn();
const mockFetch = jest.fn(async (..._a: unknown[]) => ({ ok: true, text: async () => 'secret' })); // the plain clients used before
const mockSend = jest.fn();
const mockRun = jest.fn();
const mockTask = jest.fn();
const mockCreateRun = jest.fn();
const mockUpdateRun = jest.fn();
const mockWorkflowRun = jest.fn();
const mockSession = jest.fn();
jest.mock('axios', () => {
  const api: any = { get: (...a: unknown[]) => mockGet(...a), post: jest.fn(), isAxiosError: () => false, interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } } };
  api.create = () => api;
  return { __esModule: true, default: api, ...api };
});
jest.mock('node-fetch', () => (...a: unknown[]) => mockFetch(...a));
jest.mock('dns/promises', () => ({
  lookup: async (host: string) => [{ address: host.startsWith('inside') ? '10.0.0.5' : '93.184.216.34', family: 4 }],
}));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: (...a: unknown[]) => mockSend(...a) } }));
jest.mock('../services/senderAddressPolicy', () => ({ taskCustomFromLine: async () => null }));
jest.mock('../services/chatbotService', () => ({ chatbotDb: { getChatSession: (...a: unknown[]) => mockSession(...a), getMessagesFromMessagesTable: jest.fn() } }));
jest.mock('../services/db', () => ({
  taskDb: {
    getTaskExecutionById: (...a: unknown[]) => mockRun(...a),
    getTaskById: (...a: unknown[]) => mockTask(...a),
    createTaskExecution: (...a: unknown[]) => mockCreateRun(...a),
    updateTaskExecution: (...a: unknown[]) => mockUpdateRun(...a),
  },
  subscriberDb: { addEmailHistory: jest.fn() },
  userDb: { getUserById: async () => ({ userId: 'u1' }) },
}));
jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  authenticateToken: (req: any, _res: unknown, next: () => void) => { req.user = { userId: 'u1' }; next(); },
}));
jest.mock('../middleware/emmaTokenBudget', () => ({
  ...jest.requireActual('../middleware/emmaTokenBudget'),
  requireUsageAdmission: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../services/workflowDb', () => ({
  WorkflowService: jest.fn().mockImplementation(() => ({ getWorkflowExecution: mockWorkflowRun, updateWorkflowExecution: async () => ({}) })),
}));

import { agentModeController } from '../controllers/agentModeController';
import workflowRoutes from '../routes/workflows';
import { emailService } from '../services/emailService';

const OWN = 'https://agentweb-user-files.s3.us-west-2.amazonaws.com/users/u1/report.html';
const INSIDE = [
  'http://127.0.0.1:6379/admin?x=.amazonaws.com/a.html',
  'http://169.254.169.254/latest/?q=.amazonaws.com/a.html',
  'https://inside.s3.amazonaws.com/a.html', // a name on the right host that leads to a private address
];
const page = (html: string) => ({ status: 200, headers: { 'content-type': 'text/html' }, data: Buffer.from(html) });
const REDIRECT = { status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' };

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockReset();
  jest.spyOn(globalThis, 'fetch').mockImplementation(mockFetch as any);
  mockSend.mockResolvedValue({ id: 'e1' });
});

describe('email of a task run', () => {
  const mail = async (url: string, sendHtmlReportOnly: boolean) => {
    mockRun.mockResolvedValue({ executionId: 'r1', taskId: 't1', status: 'completed', result_files: [{ url, filename: 'a.html', is_html: true }] });
    mockTask.mockResolvedValue({ taskId: 't1', userId: 'u1', name: 'Weekly', sendHtmlReportOnly });
    await emailService.sendTaskExecutionEmail('me@example.com', 'r1');
    return mockSend.mock.calls[0]?.[0].html as string | undefined;
  };

  it.each(INSIDE)('does not request %s', async (url) => {
    expect(await mail(url, true)).toBeUndefined();
    const html = await mail(url, false);
    expect(html).toContain('Error fetching HTML content');
    expect(html).not.toContain(url);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to one', async () => {
    mockGet.mockResolvedValue(REDIRECT);
    expect(await mail(OWN, true)).toBeUndefined();
    expect(await mail(OWN, false)).toContain('Error fetching HTML content');
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('mails a report in our own bucket (report only: %s)', async (reportOnly) => {
    mockGet.mockResolvedValue(page('<html><body><p>42 leads</p></body></html>'));
    expect(await mail(OWN, reportOnly)).toContain('<p>42 leads</p>');
  });

  it('says a missing report could not be fetched, and does not send it on its own', async () => {
    mockGet.mockResolvedValue({ status: 404, headers: {}, data: 'secret' });
    expect(await mail(OWN, true)).toBeUndefined();
    const html = await mail(OWN, false);
    expect(html).toContain('Error fetching HTML content');
    expect(html).not.toContain('secret');
  });
});

describe('a workflow task that is run again', () => {
  const rerunWith = async (url: string) => {
    mockWorkflowRun.mockResolvedValue({
      workflowId: 'w1', userId: 'u1', status: 'completed',
      tasks: [{ taskId: 'task-1', status: 'completed', executionId: 'r1', result: 'first result' }, { taskId: 'task-2', prompt: 'p', status: 'failed', dependsOn: ['task-1'] }],
    });
    mockRun.mockResolvedValue({ result_files: [{ url }] });
    const app = express().use(express.json()).use('/w', workflowRoutes);
    expect((await request(app).put('/w/w1/executions/e1/tasks/task-2/rerun').send({})).status).toBe(200);
    return mockCreateRun.mock.calls[0][0].prompt as string;
  };

  it.each(INSIDE)('goes on without %s', async (url) => {
    expect(await rerunWith(url)).toContain('first result');
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still reads a file in our own bucket', async () => {
    mockGet.mockResolvedValue(page('42 leads'));
    expect(await rerunWith(OWN)).toContain('Result file content:\n42 leads');
  });
});

describe('addresses taken from the reply of a scheduled chat', () => {
  it('stores an address only when amazonaws.com is its host', async () => {
    const wrong = [...INSIDE.slice(0, 2), 'http://me@127.0.0.1#.amazonaws.com/a.html', 'http://127.0.0.1\\.amazonaws.com/a.html', 'https://x.amazonaws.com.evil.com/a.html'];
    mockSession.mockResolvedValue({ sessionId: 's1', userId: 'u1', emailCampaignTaskId: 't1', messages: [{ role: 'assistant', content: [...wrong, OWN].join(' ') }] });
    mockRun.mockResolvedValue(null);
    const res: any = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await agentModeController.getSession({ params: { sessionId: 's1' }, user: { userId: 'u1' } } as any, res);
    expect(mockUpdateRun.mock.calls[0][1].result_files.map((f: { url: string }) => f.url)).toEqual([OWN]);
  });
});
