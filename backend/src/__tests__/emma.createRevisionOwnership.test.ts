/**
 * ENG-2840 (security): Emma's `create_revision` (emma/impl/tasks.ts createRevision, also `POST /api/emma/revision`) had no ownership check.
 * Any caller could list another account's result files (names and URLs) and queue a revision on that account's task. Now only the task's
 * owner or an admin may revise it, the execution must belong to the task, and a foreign task or execution answers like a missing one.
 *
 * Separately, the report revision service read the report URL with a plain axios.get; it now uses the SSRF-guarded fetch.
 */
jest.mock('../services/db', () => ({
  taskDb: { getTaskById: jest.fn(), getTaskExecutionById: jest.fn(), createTaskExecution: jest.fn() },
  userDb: { getUserById: jest.fn() },
}));
jest.mock('../utils/callerUrlFetch', () => ({
  ...jest.requireActual('../utils/callerUrlFetch'),
  fetchCallerUrlText: jest.fn(),
}));

import { taskDb, userDb } from '../services/db';
import { createRevision } from '../emma/impl/tasks';
import { fetchCallerUrlText, CallerUrlBlockedError } from '../utils/callerUrlFetch';

const getTask = taskDb.getTaskById as jest.Mock;
const getExecution = taskDb.getTaskExecutionById as jest.Mock;
const createExecution = taskDb.createTaskExecution as jest.Mock;
const getUser = userDb.getUserById as jest.Mock;
const fetchText = fetchCallerUrlText as jest.Mock;

const VICTIM_TASK = { taskId: 'victim-task', userId: 'victim-9', name: 'Theirs' };
const OWN_TASK = { taskId: 'own-task', userId: 'caller-1', name: 'Mine' };
const completedExecution = (taskId: string) => ({
  executionId: '1764590000000',
  taskId,
  status: 'completed',
  result_files: [
    { filename: 'secret-plan.html', url: 'https://bucket.example/victim/secret-plan.html' },
    { filename: 'other.png', url: 'https://bucket.example/victim/other.png' },
  ],
});

beforeEach(() => {
  jest.clearAllMocks();
  getUser.mockResolvedValue({ userId: 'caller-1', isAdmin: false });
  createExecution.mockResolvedValue(undefined);
});

describe('createRevision ownership', () => {
  it('answers another account\'s task exactly like a missing one, and lists or creates nothing', async () => {
    getTask.mockResolvedValueOnce(VICTIM_TASK);
    getExecution.mockResolvedValue(completedExecution('victim-task'));
    const foreign = await createRevision('victim-task', '1764590000000', 'make it shorter', 'caller-1');
    getTask.mockResolvedValueOnce(null);
    const missing = await createRevision('victim-task', '1764590000000', 'make it shorter', 'caller-1');

    expect(foreign).toEqual(missing);
    expect(foreign).toMatchObject({ success: false, message: 'Task not found' });
    expect(JSON.stringify(foreign)).not.toMatch(/secret-plan|bucket\.example/);
    expect(getExecution).not.toHaveBeenCalled();
    expect(createExecution).not.toHaveBeenCalled();
  });

  it('refuses another task\'s execution on the caller\'s own task, like a missing one', async () => {
    getTask.mockResolvedValue(OWN_TASK);
    getExecution.mockResolvedValueOnce(completedExecution('victim-task'));
    const foreign = await createRevision('own-task', '1764590000000', 'make it shorter', 'caller-1');
    getExecution.mockResolvedValueOnce(null);
    const missing = await createRevision('own-task', '1764590000000', 'make it shorter', 'caller-1');

    expect(foreign).toEqual(missing);
    expect(foreign).toMatchObject({ success: false, message: 'Execution not found' });
    expect(JSON.stringify(foreign)).not.toMatch(/secret-plan/);
    expect(createExecution).not.toHaveBeenCalled();
  });

  it('revises the caller\'s own task', async () => {
    getTask.mockResolvedValue(OWN_TASK);
    getExecution.mockResolvedValue(completedExecution('own-task'));
    const result = await createRevision('own-task', '1764590000000', 'make it shorter', 'caller-1', 'secret-plan.html');

    expect(result).toMatchObject({ success: true, taskId: 'own-task', assetType: 'report' });
    expect(createExecution).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'own-task', userId: 'caller-1', original_execution_id: '1764590000000' }));
    expect(getUser).not.toHaveBeenCalled();
  });

  it('lets an admin revise another account\'s task (as on the portal route), recorded as the runner', async () => {
    getTask.mockResolvedValue(VICTIM_TASK);
    getExecution.mockResolvedValue(completedExecution('victim-task'));
    getUser.mockResolvedValueOnce({ userId: 'caller-1', isAdmin: true });
    const result = await createRevision('victim-task', '1764590000000', 'make it shorter', 'caller-1', 'secret-plan.html');

    expect(result).toMatchObject({ success: true });
    expect(createExecution).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'victim-task', userId: 'victim-9', run_user_id: 'caller-1' }));
  });
});

describe('report revision reads the report through the guarded fetch', () => {
  // Loaded lazily: the service pulls in agentModeService, which this file does not need for the ownership tests above.
  const load = () => {
    jest.doMock('../services/agentModeService', () => ({ agentModeService: { callLLM: jest.fn() } }));
    jest.doMock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn() } }));
    return require('../services/reportRevisionService').reportRevisionService;
  };

  it('passes the URL, a 5 MB cap and a 15 s limit to the guarded fetch', async () => {
    const service = load();
    fetchText.mockResolvedValueOnce('<html>report</html>');
    await expect((service as any).fetchContentFromUrl('https://bucket.example/r.html')).resolves.toBe('<html>report</html>');
    expect(fetchText).toHaveBeenCalledWith('https://bucket.example/r.html', { tool: 'report_revision', maxBytes: 5 * 1024 * 1024, timeoutMs: 15_000 });
  });

  it('answers a refused URL as "no content", so the revision stops before any model call', async () => {
    const service = load();
    fetchText.mockRejectedValueOnce(new CallerUrlBlockedError());
    await expect((service as any).fetchContentFromUrl('http://169.254.169.254/latest/')).resolves.toBeNull();
  });
});
