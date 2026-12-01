/**
 * ENG-2840 (security): a task route that takes both a task id and an execution id must only act on an execution of that task.
 *
 * Execution ids are millisecond timestamps, so they can be guessed. Each route below checked that the caller owns the task named in the
 * path, then loaded the execution by its id alone:
 *  - POST /:taskId/executions/:executionId/update-knowledge-base read another account's execution (result, error, result files) into
 *    a model prompt and saved the output into the caller's own knowledge base;
 *  - PUT /:taskId/executions/:executionId/kill stopped another account's running execution;
 *  - PUT /:id/executions/:executionId/interactions/:interactionId answered another account's pending question and returned that
 *    execution in full;
 *  - GET /:id/executions/:executionId with a temporary `task-` id skipped the owner check entirely.
 *  - PUT /:id/executions/:executionId (feedback), and PUT .../archive and .../unarchive, wrote to another account's execution and
 *    returned the whole row (and created a row for an unknown id);
 *  - POST /:id/executions/revision put another task's execution's files into the revision prompt (original_execution_id);
 *  - POST /executions/update-report wrote the revised report under a task id taken from the body.
 * A foreign execution now answers exactly like a missing one, before any read, model call or write.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../utils/callerUrlFetch', () => ({
  ...jest.requireActual('../utils/callerUrlFetch'),
  fetchCallerUrlText: jest.fn(),
}));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getGCSPPrivateKey: jest.fn().mockResolvedValue('test-key'),
}));
const mockKbFile = {
  exists: jest.fn().mockResolvedValue([false]),
  download: jest.fn(),
  save: jest.fn().mockResolvedValue(undefined),
  getSignedUrl: jest.fn().mockResolvedValue(['https://storage.example/kb.txt']),
};
jest.mock('@google-cloud/storage', () => ({
  Storage: jest.fn().mockImplementation(() => ({ bucket: () => ({ file: () => mockKbFile }) })),
}));
jest.mock('../services/agentModeService', () => ({
  agentModeService: { callLLM: jest.fn() },
}));
jest.mock('../services/reportRevisionService', () => ({
  reportRevisionService: { createReportRevision: jest.fn(), updateReport: jest.fn() },
}));
jest.mock('../services/chatbotService');
jest.mock('../services/db', () => ({
  taskDb: {
    getTaskById: jest.fn(),
    getTaskExecutionById: jest.fn(),
    updateTask: jest.fn(),
    updateTaskExecution: jest.fn(),
    killTaskExecution: jest.fn(),
    archiveExecution: jest.fn(),
    unarchiveExecution: jest.fn(),
    createTaskExecution: jest.fn(),
  },
  userDb: { getUserById: jest.fn() },
  subscriberDb: {},
  orgDb: {},
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'caller-1', isAdmin: false };
    next();
  },
}));

import { fetchCallerUrlText } from '../utils/callerUrlFetch';
import { taskDb, userDb } from '../services/db';
import { agentModeService } from '../services/agentModeService';
import { reportRevisionService } from '../services/reportRevisionService';

const router = require('../routes/tasks').default;

const mocked = {
  fetchText: fetchCallerUrlText as jest.Mock,
  getTask: taskDb.getTaskById as jest.Mock,
  getExecution: taskDb.getTaskExecutionById as jest.Mock,
  updateTask: taskDb.updateTask as jest.Mock,
  updateExecution: taskDb.updateTaskExecution as jest.Mock,
  kill: taskDb.killTaskExecution as jest.Mock,
  getUser: userDb.getUserById as jest.Mock,
  archive: taskDb.archiveExecution as jest.Mock,
  unarchive: taskDb.unarchiveExecution as jest.Mock,
  createExecution: taskDb.createTaskExecution as jest.Mock,
  createReportRevision: reportRevisionService.createReportRevision as jest.Mock,
  updateReport: reportRevisionService.updateReport as jest.Mock,
  callLLM: agentModeService.callLLM as jest.Mock,
};

const OWN_TASK = { taskId: 'own-task', userId: 'caller-1', name: 'Mine', prompt: 'p', knowledgeBaseType: 'private' };
const FOREIGN_EXECUTION = {
  executionId: '1764590000000',
  taskId: 'victim-task',
  userId: 'victim-9',
  status: 'running',
  result: 'victim secret result',
  result_files: [{ filename: 'report.html', url: 'https://bucket.example/victim/report.html' }],
  userInteractions: [{ id: 'q1', status: 'pending', question: 'Approve?' }],
};
const ownExecution = (over: Record<string, unknown> = {}) => ({
  ...FOREIGN_EXECUTION,
  taskId: 'own-task',
  userId: 'caller-1',
  result: 'my result',
  result_files: [{ filename: 'report.html', url: 'https://bucket.example/mine/report.html' }],
  ...over,
});

let app: express.Express;
beforeEach(() => {
  jest.clearAllMocks();
  app = express();
  app.use(express.json());
  app.use('/api/tasks', router);
  mocked.getTask.mockResolvedValue(OWN_TASK);
  mocked.getUser.mockResolvedValue({ userId: 'caller-1', isAdmin: false });
  mocked.callLLM.mockResolvedValue({ choices: [{ message: { content: '# KB' } }] });
  mocked.updateExecution.mockResolvedValue({});
  mocked.kill.mockResolvedValue({ status: 'killed' });
  mocked.fetchText.mockResolvedValue('<p>report</p>');
});

describe('update-knowledge-base', () => {
  const url = (executionId: string) => `/api/tasks/own-task/executions/${executionId}/update-knowledge-base`;

  it('answers another task\'s execution exactly like a missing one, before any read, model call or write', async () => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const foreign = await request(app).post(url(FOREIGN_EXECUTION.executionId));
    mocked.getExecution.mockResolvedValueOnce(null);
    const missing = await request(app).post(url('1764590000001'));

    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(mocked.fetchText).not.toHaveBeenCalled();
    expect(mocked.callLLM).not.toHaveBeenCalled();
    expect(mockKbFile.save).not.toHaveBeenCalled();
    expect(mocked.updateTask).not.toHaveBeenCalled();
    expect(mocked.updateExecution).not.toHaveBeenCalled();
  });

  it('updates from the task\'s own execution, reading its result files through the guarded fetch with limits', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    const res = await request(app).post(url(FOREIGN_EXECUTION.executionId));

    expect(res.status).toBe(200);
    expect(mocked.fetchText).toHaveBeenCalledWith('https://bucket.example/mine/report.html', {
      tool: 'task_kb_update', userId: 'caller-1', maxBytes: 5 * 1024 * 1024, timeoutMs: 15_000,
    });
    expect(mocked.callLLM.mock.calls[0][1][0].content).toContain('<p>report</p>');
    expect(mockKbFile.save).toHaveBeenCalledTimes(1);
  });

  it('skips a result file the guarded fetch refuses and still updates', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution({ result_files: [{ filename: 'x.html', url: 'http://169.254.169.254/latest/' }] }));
    const { CallerUrlBlockedError } = jest.requireActual('../utils/callerUrlFetch');
    mocked.fetchText.mockRejectedValueOnce(new CallerUrlBlockedError());
    const res = await request(app).post(url(FOREIGN_EXECUTION.executionId));

    expect(res.status).toBe(200);
    expect(mocked.callLLM.mock.calls[0][1][0].content).not.toContain('Result Files Content');
  });
});

describe('kill', () => {
  const url = (executionId: string) => `/api/tasks/own-task/executions/${executionId}/kill`;

  it('does not stop another task\'s running execution, and answers like a missing one', async () => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const foreign = await request(app).put(url(FOREIGN_EXECUTION.executionId));
    mocked.getExecution.mockResolvedValueOnce(null);
    const missing = await request(app).put(url('1764590000001'));

    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(mocked.kill).not.toHaveBeenCalled();
  });

  it('stops the task\'s own running execution', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    const res = await request(app).put(url(FOREIGN_EXECUTION.executionId));
    expect(res.status).toBe(200);
    expect(mocked.kill).toHaveBeenCalledWith(FOREIGN_EXECUTION.executionId);
  });
});

describe('answer an interaction', () => {
  const url = (executionId: string) => `/api/tasks/own-task/executions/${executionId}/interactions/q1`;

  it('does not answer another task\'s question or return its execution', async () => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const res = await request(app).put(url(FOREIGN_EXECUTION.executionId)).send({ response: 'yes' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Execution not found' });
    expect(JSON.stringify(res.body)).not.toContain('victim');
    expect(mocked.updateExecution).not.toHaveBeenCalled();
  });

  it('answers the task\'s own question', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    mocked.updateExecution.mockResolvedValueOnce({ executionId: 'e' });
    const res = await request(app).put(url(FOREIGN_EXECUTION.executionId)).send({ response: 'yes' });

    expect(res.status).toBe(200);
    expect(mocked.updateExecution).toHaveBeenCalledWith(FOREIGN_EXECUTION.executionId, {
      userInteractions: [expect.objectContaining({ id: 'q1', response: 'yes', status: 'answered' })],
    });
  });
});

describe('read an execution of a temporary task- id', () => {
  const url = '/api/tasks/task-1764500000000/executions/1764590000000';
  const workflowExecution = (userId: string) => ({ ...FOREIGN_EXECUTION, taskId: 'task-1764500000000', userId });

  it('answers another account\'s execution exactly like a missing one', async () => {
    mocked.getExecution.mockResolvedValueOnce(workflowExecution('victim-9'));
    const foreign = await request(app).get(url);
    mocked.getExecution.mockResolvedValueOnce(null);
    const missing = await request(app).get(url);

    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(JSON.stringify(foreign.body)).not.toContain('victim');
  });

  it('returns the caller\'s own execution', async () => {
    mocked.getExecution.mockResolvedValueOnce(workflowExecution('caller-1'));
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe('caller-1');
  });

  it('lets an admin read it, as on the task-row branch', async () => {
    mocked.getExecution.mockResolvedValueOnce(workflowExecution('victim-9'));
    mocked.getUser.mockResolvedValueOnce({ userId: 'caller-1', isAdmin: true });
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
  });

  it('keeps the task-row branch unchanged: the task owner reads an execution of that task', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    const res = await request(app).get('/api/tasks/own-task/executions/1764590000000');
    expect(res.status).toBe(200);
  });
});

describe('feedback, archive and unarchive', () => {
  it.each([
    ['feedback', () => request(app).put('/api/tasks/own-task/executions/1764590000000').send({ feedback: 'accepted' }), () => mocked.updateExecution],
    ['archive', () => request(app).put('/api/tasks/own-task/executions/1764590000000/archive'), () => mocked.archive],
    ['unarchive', () => request(app).put('/api/tasks/own-task/executions/1764590000000/unarchive'), () => mocked.unarchive],
  ])('%s: another task\'s execution or an unknown id answers 404 and nothing is written or returned', async (_name, send, writer) => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const foreign = await send();
    mocked.getExecution.mockResolvedValueOnce(null);
    const missing = await send();

    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(JSON.stringify(foreign.body)).not.toContain('victim');
    expect(writer()).not.toHaveBeenCalled();
  });

  it.each([
    ['feedback', () => request(app).put('/api/tasks/own-task/executions/1764590000000').send({ feedback: 'accepted' }), () => mocked.updateExecution],
    ['archive', () => request(app).put('/api/tasks/own-task/executions/1764590000000/archive'), () => mocked.archive],
    ['unarchive', () => request(app).put('/api/tasks/own-task/executions/1764590000000/unarchive'), () => mocked.unarchive],
  ])('%s: the task\'s own execution is updated', async (_name, send, writer) => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    writer().mockResolvedValueOnce({ executionId: '1764590000000' });
    const res = await send();
    expect(res.status).toBe(200);
    expect(writer()).toHaveBeenCalledTimes(1);
  });
});

describe('report revision', () => {
  const body = { revision_prompt: 'shorter', report_url: 'https://bucket.example/mine/report.html' };

  it('refuses an original execution of another task before creating anything', async () => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const res = await request(app).post('/api/tasks/own-task/executions/revision').send({ ...body, original_execution_id: FOREIGN_EXECUTION.executionId });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Execution not found' });
    expect(mocked.createExecution).not.toHaveBeenCalled();
    expect(mocked.createReportRevision).not.toHaveBeenCalled();
  });

  it('revises from the task\'s own original execution', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    mocked.createReportRevision.mockResolvedValueOnce({ success: true, resultFile: { filename: 'r.html' } });
    const res = await request(app).post('/api/tasks/own-task/executions/revision').send({ ...body, original_execution_id: FOREIGN_EXECUTION.executionId });

    expect(res.status).toBe(201);
    expect(mocked.createReportRevision).toHaveBeenCalledWith('own-task', expect.any(String), body.report_url, 'shorter', 'caller-1', FOREIGN_EXECUTION.executionId);
  });

  it('refuses another task\'s original execution on the image path too', async () => {
    mocked.getExecution.mockResolvedValueOnce(FOREIGN_EXECUTION);
    const res = await request(app).post('/api/tasks/own-task/executions/revision').send({
      revision_prompt: 'brighter', image_url: 'https://bucket.example/mine/a.png', original_execution_id: FOREIGN_EXECUTION.executionId,
    });

    expect(res.status).toBe(404);
    expect(mocked.createExecution).not.toHaveBeenCalled();
  });

  it('refuses an original_execution_id that is not text, before any lookup', async () => {
    const res = await request(app).post('/api/tasks/own-task/executions/revision').send({ ...body, original_execution_id: [FOREIGN_EXECUTION.executionId] });

    expect(res.status).toBe(400);
    expect(mocked.getExecution).not.toHaveBeenCalled();
    expect(mocked.createExecution).not.toHaveBeenCalled();
  });

  it('update-report writes under the execution\'s own task, never a task id from the body', async () => {
    mocked.getExecution.mockResolvedValueOnce(ownExecution());
    mocked.updateReport.mockResolvedValueOnce({ success: true, resultFile: { filename: 'r.html' } });
    const res = await request(app).post('/api/tasks/executions/update-report').send({
      report_url: body.report_url, execution_id: FOREIGN_EXECUTION.executionId, revision_prompt: 'shorter', task_id: 'victim-task',
    });

    expect(res.status).toBe(200);
    expect(mocked.updateReport).toHaveBeenCalledWith(body.report_url, FOREIGN_EXECUTION.executionId, 'shorter', 'own-task');
  });
});
