/**
 * ENG-3258: a Vertex (platform KB) timeout must not fail search_knowledge_base outright.
 * Retry once; then degrade to connected sources (ClickUp/Drive) flagged as incomplete;
 * with nothing at all, report a retryable timeout — never a confident "no results".
 */
import { AgentModeService } from '../services/agentModeService';
import { searchPlatformKnowledgeBase } from '../services/chatbotService';

jest.mock('@google-cloud/storage');
jest.mock('../utils/secretsManager');
jest.mock('axios');

jest.mock('../services/chatbotService', () => ({
  chatbotDb: {},
  searchPlatformKnowledgeBase: jest.fn(),
}));

const mockGetAccessToken = jest.fn();
const mockGetWorkspaces = jest.fn();
const mockListDocs = jest.fn();
const mockReadDocContent = jest.fn();
const mockListTasks = jest.fn();
jest.mock('../services/clickupService', () => ({
  getAccessToken: (...args: any[]) => mockGetAccessToken(...args),
  getWorkspaces: (...args: any[]) => mockGetWorkspaces(...args),
  listDocs: (...args: any[]) => mockListDocs(...args),
  readDocContent: (...args: any[]) => mockReadDocContent(...args),
  listTaskSummaries: (...args: any[]) => mockListTasks(...args),
  readTaskContent: jest.fn(),
  createDoc: jest.fn(),
  createPageInDoc: jest.fn(),
  listSpaces: jest.fn(),
  listFolders: jest.fn(),
}));

const mockGetUserById = jest.fn();
jest.mock('../services/db', () => ({
  userDb: {
    getUserById: (...args: any[]) => mockGetUserById(...args),
    updateUser: jest.fn(),
  },
  taskDb: {
    getTasksWithKnowledgeBase: jest.fn().mockResolvedValue([]),
    getAllPublicKnowledgeBaseTasks: jest.fn().mockResolvedValue([]),
    getTaskById: jest.fn(),
  },
}));

jest.mock('../utils/crypto', () => ({
  encryptPassword: jest.fn(),
  decryptPassword: jest.fn(),
}));

function timeoutError() {
  const e: any = new Error('searchPlatformKnowledgeBase timed out after 10s');
  e.code = 'KNOWLEDGE_BASE_SEARCH_TIMEOUT';
  return e;
}

describe('search_knowledge_base — platform KB timeout (ENG-3258)', () => {
  let svc: AgentModeService;
  const mockPlatform = searchPlatformKnowledgeBase as jest.MockedFunction<typeof searchPlatformKnowledgeBase>;

  beforeEach(async () => {
    jest.clearAllMocks();
    svc = new AgentModeService();
    await svc.initialize();
    mockGetUserById.mockResolvedValue({ userId: 'user-123', googleDriveFolders: [] });
    mockGetAccessToken.mockResolvedValue(null);
  });

  it('retries a timeout once and returns the retry results', async () => {
    mockPlatform
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce([{ id: '1', content: 'Pricing doc', metadata: { source: 'public-knowledge-base' } } as any]);

    const result = await (svc as any).searchKnowledgeBase('pricing', 5, 'user-123');

    expect(mockPlatform).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.scanIncomplete).toBeUndefined();
    expect(result.platformSearchTimedOut).toBeUndefined();
  });

  it('degrades to ClickUp results, flagged incomplete, when both attempts time out', async () => {
    mockPlatform.mockRejectedValue(timeoutError());
    mockGetAccessToken.mockResolvedValue('tok');
    mockGetWorkspaces.mockResolvedValue([{ id: 'w1', name: 'WS' }]);
    mockListDocs.mockResolvedValue([{ id: 'd1', name: 'Pricing plan' }]);
    mockReadDocContent.mockResolvedValue('pricing details');
    mockListTasks.mockResolvedValue([]);

    const result = await (svc as any).searchKnowledgeBase('pricing', 5, 'user-123');

    expect(mockPlatform).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.results.map((r: any) => r.source)).toEqual(['clickup/WS/Pricing plan']);
    expect(result.scanIncomplete).toBe(true);
    expect(result.platformSearchTimedOut).toBe(true);
    expect(result.message).toMatch(/timed out/);
  });

  it('returns a retryable timeout failure, not "no results", when nothing else answered', async () => {
    mockPlatform.mockRejectedValue(timeoutError());

    const result = await (svc as any).searchKnowledgeBase('pricing', 5, 'user-123');

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.error).toBe('KNOWLEDGE_BASE_SEARCH_TIMEOUT');
    expect(result.message).not.toMatch(/No knowledge base results found/);
  });

  it('does not retry or swallow non-timeout platform errors', async () => {
    mockPlatform.mockRejectedValue(new Error('PERMISSION_DENIED'));

    const result = await (svc as any).searchKnowledgeBase('pricing', 5, 'user-123');

    expect(mockPlatform).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe('PERMISSION_DENIED');
  });
});
