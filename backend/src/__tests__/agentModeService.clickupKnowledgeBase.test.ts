import { AgentModeService } from '../services/agentModeService';
import { toolResultError } from '../utils/toolResultError';
import { classifyToolErrorClass } from '../utils/toolErrorClassifier';
import { classifyToolFailureType } from '../utils/toolFailureType';

function makeAxiosError(status: number, message = 'Request failed') {
  const err: any = new Error(message);
  err.response = { status };
  return err;
}

// Mock dependencies
jest.mock('@google-cloud/storage');
jest.mock('../utils/secretsManager');
jest.mock('axios');

// Mock chatbotService to prevent Vertex AI connections
jest.mock('../services/chatbotService', () => ({
  chatbotDb: {},
  searchPlatformKnowledgeBase: jest.fn().mockResolvedValue([]),
}));

// Mock clickupService — the shared ClickUp API layer
const mockGetAccessToken = jest.fn();
const mockGetWorkspaces = jest.fn();
const mockListDocs = jest.fn();
const mockReadDocContent = jest.fn();
const mockListTasks = jest.fn();
const mockReadTaskContent = jest.fn();
const mockCreateDoc = jest.fn();
const mockCreatePageInDoc = jest.fn();
const mockListSpaces = jest.fn();
const mockListFolders = jest.fn();
jest.mock('../services/clickupService', () => ({
  getAccessToken: (...args: any[]) => mockGetAccessToken(...args),
  getWorkspaces: (...args: any[]) => mockGetWorkspaces(...args),
  listDocs: (...args: any[]) => mockListDocs(...args),
  readDocContent: (...args: any[]) => mockReadDocContent(...args),
  listTaskSummaries: (...args: any[]) => mockListTasks(...args),
  readTaskContent: (...args: any[]) => mockReadTaskContent(...args),
  createDoc: (...args: any[]) => mockCreateDoc(...args),
  createPageInDoc: (...args: any[]) => mockCreatePageInDoc(...args),
  listSpaces: (...args: any[]) => mockListSpaces(...args),
  listFolders: (...args: any[]) => mockListFolders(...args),
}));

// Mock userDb (needed by getUserGoogleDriveFolders in listKnowledgeBaseFiles)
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

describe('AgentModeService - ClickUp Knowledge Base', () => {
  let agentModeService: AgentModeService;

  beforeEach(async () => {
    jest.clearAllMocks();
    agentModeService = new AgentModeService();
    await agentModeService.initialize();

    // Default: user has no Google Drive folders
    mockGetUserById.mockResolvedValue({ userId: 'user-123', googleDriveFolders: [] });
  });

  describe('readClickUpSharedDoc', () => {
    it('should return error when ClickUp is not connected', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'My Doc', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('ClickUp not connected');
    });

    it('should return error when workspace is not accessible', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-other', name: 'Other' }]);

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'My Doc', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('Not authorized to access this ClickUp workspace');
    });

    it('should return error when document not found in workspace', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Other Doc', dateCreated: '1000', dateUpdated: '2000' },
      ]);

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'Missing Doc', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('not found in ClickUp workspace');
    });

    it('should successfully read a ClickUp document', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'My Doc', dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadDocContent.mockResolvedValue('# Page 1\n\nDocument content here.');

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'My Doc', 'user-123');
      expect(result.success).toBe(true);
      expect(result.kb_identifier).toBe('clickup:ws-1');
      expect(result.file_name).toBe('My Doc');
      expect(result.name).toBe('Test Workspace');
      expect(result.content).toContain('Document content here.');
      expect(result.type).toBe('clickup');
    });

    it('should truncate content exceeding 1MB', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'WS' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Large Doc', dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadDocContent.mockResolvedValue('x'.repeat(1100000));

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'Large Doc', 'user-123');
      expect(result.success).toBe(true);
      expect(result.content).toContain('[Content truncated due to size limit]');
      expect(result.content.length).toBeLessThan(1100000);
    });

    it('should handle API errors gracefully', async () => {
      mockGetAccessToken.mockRejectedValue(new Error('API Error'));

      const result = await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'My Doc', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to read ClickUp document');
    });
  });

  describe('readSingleKnowledgeBaseFile - ClickUp routing', () => {
    it('should route clickup: identifiers to readClickUpSharedDoc', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).readSingleKnowledgeBaseFile('clickup:ws-1', 'My Doc', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('ClickUp not connected');
    });
  });

  describe('listKnowledgeBaseFiles - ClickUp integration', () => {
    it('should include ClickUp docs in knowledge base listing', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Product Spec', dateCreated: '1000', dateUpdated: '2000' },
        { id: 'doc-2', name: 'Meeting Notes', dateCreated: '3000', dateUpdated: '4000' },
      ]);

      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);

      const clickUpKb = result.knowledge_bases.find((kb: any) => kb.type === 'clickup');
      expect(clickUpKb).toBeDefined();
      expect(clickUpKb.identifier).toBe('clickup:ws-1');
      expect(clickUpKb.name).toBe('ClickUp - My Workspace');
      expect(clickUpKb.files).toHaveLength(2);
      expect(clickUpKb.files[0].fileName).toBe('Product Spec');
      expect(clickUpKb.files[0].docId).toBe('doc-1');
      expect(clickUpKb.files[1].fileName).toBe('Meeting Notes');
    });

    it('should not include ClickUp when user has no token', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);

      const clickUpKb = result.knowledge_bases?.find((kb: any) => kb.type === 'clickup');
      expect(clickUpKb).toBeUndefined();
    });

    it('should handle ClickUp API errors without failing the whole listing', async () => {
      mockGetAccessToken.mockRejectedValue(new Error('ClickUp API error'));

      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);
    });
  });

  describe('searchKnowledgeBase - ClickUp integration', () => {
    it('should include ClickUp docs matching by name', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Product Roadmap', dateCreated: '1000', dateUpdated: '2000' },
        { id: 'doc-2', name: 'Meeting Notes', dateCreated: '3000', dateUpdated: '4000' },
      ]);
      mockReadDocContent
        .mockResolvedValueOnce('# Roadmap\n\nQ1 goals: Launch feature X.')
        .mockResolvedValueOnce('Notes from last meeting.');

      const result = await (agentModeService as any).searchKnowledgeBase('roadmap', 5, 'user-123');
      expect(result.success).toBe(true);

      const clickUpResults = result.results.filter((r: any) => r.source.startsWith('clickup/'));
      expect(clickUpResults).toHaveLength(1);
      expect(clickUpResults[0].source).toBe('clickup/My Workspace/Product Roadmap');
      expect(clickUpResults[0].content).toContain('Q1 goals');
    });

    it('should include ClickUp docs matching by content', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Q2 Plan', dateCreated: '1000', dateUpdated: '2000' },
        { id: 'doc-2', name: 'Meeting Notes', dateCreated: '3000', dateUpdated: '4000' },
      ]);
      mockReadDocContent
        .mockResolvedValueOnce('Improve customer engagement through targeted campaigns.')
        .mockResolvedValueOnce('Discussed office supplies.');

      const result = await (agentModeService as any).searchKnowledgeBase('customer engagement', 5, 'user-123');
      expect(result.success).toBe(true);

      const clickUpResults = result.results.filter((r: any) => r.source.startsWith('clickup/'));
      expect(clickUpResults).toHaveLength(1);
      expect(clickUpResults[0].source).toBe('clickup/My Workspace/Q2 Plan');
      expect(clickUpResults[0].content).toContain('customer engagement');
    });

    it('should not search ClickUp when user has no token', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).searchKnowledgeBase('test', 5, 'user-123');
      expect(result.success).toBe(true);
      expect(mockGetWorkspaces).not.toHaveBeenCalled();
    });

    it('should handle ClickUp search errors without failing the whole search', async () => {
      mockGetAccessToken.mockRejectedValue(new Error('ClickUp API error'));

      const result = await (agentModeService as any).searchKnowledgeBase('test', 5, 'user-123');
      expect(result.success).toBe(true);
    });

    it('should perform case-insensitive matching for search', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'WS' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'PRODUCT SPEC', dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadDocContent.mockResolvedValue('Product specification.');

      const result = await (agentModeService as any).searchKnowledgeBase('product', 5, 'user-123');
      expect(result.success).toBe(true);
      const clickUpResult = result.results.find((r: any) => r.source.startsWith('clickup/'));
      expect(clickUpResult).toBeDefined();
    });

    it('should truncate search results to 5000 characters', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'WS' }]);
      mockListDocs.mockResolvedValue([
        { id: 'doc-1', name: 'Big Doc', dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadDocContent.mockResolvedValue('big ' + 'x'.repeat(10000));

      const result = await (agentModeService as any).searchKnowledgeBase('big', 5, 'user-123');
      const clickUpResult = result.results.find((r: any) => r.source.startsWith('clickup/'));
      expect(clickUpResult).toBeDefined();
      expect(clickUpResult.content).toContain('[Content truncated]');
      expect(clickUpResult.content.length).toBeLessThan(10000);
    });
  });

  // ============================================
  // ClickUp Tasks integration tests
  // ============================================

  describe('readClickUpTask', () => {
    it('should return error when ClickUp is not connected', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'My Task', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('ClickUp not connected');
    });

    it('should return error when workspace is not accessible', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-other', name: 'Other' }]);

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'My Task', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('Not authorized to access this ClickUp workspace');
    });

    it('should return error when task not found in workspace', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Other Task', description: '', status: 'open', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '1000', dateUpdated: '2000' },
      ]);

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'Missing Task', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('not found in ClickUp workspace');
    });

    it('should successfully read a ClickUp task', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Build Feature', description: 'Build it', status: 'in progress', assignees: ['alice'], dueDate: '1700000000000', tags: ['frontend'], priority: 'high', attachments: [{ id: 'att-1', title: 'spec.pdf', url: 'https://att.url/spec.pdf', size: 1234 }], dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadTaskContent.mockResolvedValue('# Build Feature\n\n**Status:** in progress\n\n## Description\n\nBuild it');

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'Build Feature', 'user-123');
      expect(result.success).toBe(true);
      expect(result.kb_identifier).toBe('clickup-tasks:ws-1');
      expect(result.file_name).toBe('Build Feature');
      expect(result.name).toBe('Test Workspace');
      expect(result.content).toContain('Build Feature');
      expect(result.type).toBe('clickup-tasks');
    });

    it('should truncate content exceeding 1MB', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'WS' }]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Large Task', description: '', status: 'open', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '1000', dateUpdated: '2000' },
      ]);
      mockReadTaskContent.mockResolvedValue('x'.repeat(1100000));

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'Large Task', 'user-123');
      expect(result.success).toBe(true);
      expect(result.content).toContain('[Content truncated due to size limit]');
      expect(result.content.length).toBeLessThan(1100000);
    });

    it('should handle API errors gracefully', async () => {
      mockGetAccessToken.mockRejectedValue(new Error('API Error'));

      const result = await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'My Task', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to read ClickUp task');
    });
  });

  describe('readSingleKnowledgeBaseFile - ClickUp tasks routing', () => {
    it('should route clickup-tasks: identifiers to readClickUpTask', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).readSingleKnowledgeBaseFile('clickup-tasks:ws-1', 'My Task', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('ClickUp not connected');
    });
  });

  describe('listKnowledgeBaseFiles - ClickUp tasks integration', () => {
    it('should include ClickUp tasks in knowledge base listing', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Build Feature', description: 'Build it', status: 'in progress', assignees: ['alice'], dueDate: '1700000000000', tags: ['frontend'], priority: 'high', attachments: [], dateCreated: '1000', dateUpdated: '2000' },
        { id: 'task-2', name: 'Fix Bug', description: '', status: 'open', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '3000', dateUpdated: '4000' },
      ]);

      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);

      const tasksKb = result.knowledge_bases.find((kb: any) => kb.type === 'clickup-tasks');
      expect(tasksKb).toBeDefined();
      expect(tasksKb.identifier).toBe('clickup-tasks:ws-1');
      expect(tasksKb.name).toBe('ClickUp Tasks - My Workspace');
      expect(tasksKb.files).toHaveLength(2);
      expect(tasksKb.files[0].fileName).toBe('Build Feature');
      expect(tasksKb.files[0].taskId).toBe('task-1');
      expect(tasksKb.files[0].status).toBe('in progress');
      expect(tasksKb.files[0].priority).toBe('high');
      expect(tasksKb.files[1].fileName).toBe('Fix Bug');
    });

    it('should not include ClickUp tasks when user has no token', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);

      const tasksKb = result.knowledge_bases?.find((kb: any) => kb.type === 'clickup-tasks');
      expect(tasksKb).toBeUndefined();
    });
  });

  describe('searchKnowledgeBase - ClickUp tasks integration', () => {
    it('should include ClickUp tasks matching by name', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Fix Login Bug', description: 'Users cannot log in with SSO', status: 'open', assignees: [], dueDate: null, tags: [], priority: 'urgent', attachments: [], dateCreated: '1000', dateUpdated: '2000' },
        { id: 'task-2', name: 'Add Feature', description: 'New dashboard feature', status: 'done', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '3000', dateUpdated: '4000' },
      ]);
      // No docs to read
      mockReadDocContent.mockResolvedValue('');

      const result = await (agentModeService as any).searchKnowledgeBase('login', 5, 'user-123');
      expect(result.success).toBe(true);

      const taskResults = result.results.filter((r: any) => r.source.startsWith('clickup-tasks/'));
      expect(taskResults).toHaveLength(1);
      expect(taskResults[0].source).toBe('clickup-tasks/My Workspace/Fix Login Bug');
      expect(taskResults[0].content).toContain('Fix Login Bug');
      // ENG-3229: a search hit carries no custom fields; it must not read as a full task.
      expect(taskResults[0].content).toContain('Custom fields and attachments are not shown here; read the task to see them.');
    });

    it('should include ClickUp tasks matching by description', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([
        { id: 'task-1', name: 'Improve UX', description: 'Enhance the customer onboarding flow', status: 'open', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '1000', dateUpdated: '2000' },
        { id: 'task-2', name: 'Other Task', description: 'Something else', status: 'done', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '3000', dateUpdated: '4000' },
      ]);
      mockReadDocContent.mockResolvedValue('');

      const result = await (agentModeService as any).searchKnowledgeBase('onboarding', 5, 'user-123');
      expect(result.success).toBe(true);

      const taskResults = result.results.filter((r: any) => r.source.startsWith('clickup-tasks/'));
      expect(taskResults).toHaveLength(1);
      expect(taskResults[0].source).toBe('clickup-tasks/My Workspace/Improve UX');
    });

    it('should handle ClickUp tasks search errors without failing the whole search', async () => {
      // First call for docs succeeds, tasks will use same token
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'WS' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockRejectedValue(new Error('Tasks API error'));

      const result = await (agentModeService as any).searchKnowledgeBase('test', 5, 'user-123');
      expect(result.success).toBe(true);
    });
  });

  // ============================================
  // writeClickUpDoc tests
  // ============================================

  describe('writeClickUpDoc', () => {
    it('should return error when ClickUp is not connected', async () => {
      mockGetAccessToken.mockResolvedValue(null);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', '# Content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('ClickUp not connected');
    });

    it('should return error when workspace is not accessible', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-other', name: 'Other' }]);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', '# Content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toBe('Not authorized to access this ClickUp workspace');
    });

    it('should successfully create a ClickUp doc at workspace root and attach content as a page', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockResolvedValue({ id: 'doc-new-1', name: 'New Doc' });
      mockCreatePageInDoc.mockResolvedValue({ id: 'page-1', name: 'New Doc' });

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', '# Hello\n\nWorld', 'user-123');
      expect(result.success).toBe(true);
      expect(result.docId).toBe('doc-new-1');
      expect(result.message).toContain('New Doc');
      expect(mockCreateDoc).toHaveBeenCalledWith('ck_token', 'ws-1', 'New Doc');
      expect(mockCreatePageInDoc).toHaveBeenCalledWith('ck_token', 'ws-1', 'doc-new-1', 'New Doc', '# Hello\n\nWorld');
    });

    it('should handle API errors gracefully', async () => {
      mockGetAccessToken.mockRejectedValue(new Error('API Error'));

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to create ClickUp document');
    });

    it('should create a page inside a parent doc when parent_doc_id is provided', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreatePageInDoc.mockResolvedValue({ id: 'page-1', name: 'Page Doc' });

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'Page Doc', 'content', 'user-123', 'parent-doc-99');
      expect(result.success).toBe(true);
      expect(mockCreatePageInDoc).toHaveBeenCalledWith('ck_token', 'ws-1', 'parent-doc-99', 'Page Doc', 'content');
      expect(mockCreateDoc).not.toHaveBeenCalled();
      expect(result.message).toContain('parent-doc-99');
    });

    it('should still fail entirely when doc creation itself fails', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockRejectedValue(new Error('Forbidden'));

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Failed to create ClickUp document');
      expect(mockCreatePageInDoc).not.toHaveBeenCalled();
    });

    it('should report partial success with the doc id when content-page creation fails after the doc was already created', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockResolvedValue({ id: 'doc-new-2', name: 'New Doc' });
      mockCreatePageInDoc.mockRejectedValue(new Error('ClickUp page API down'));

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result.success).toBe(true);
      expect(result.docId).toBe('doc-new-2');
      expect(result.message).toContain('doc-new-2');
      expect(result.message).toContain('parent_doc_id');
    });

    it('should still create a content page when content is an empty string', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockResolvedValue({ id: 'doc-new-3', name: 'New Doc' });
      mockCreatePageInDoc.mockResolvedValue({ id: 'page-3', name: 'New Doc' });

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', '', 'user-123');
      expect(result.success).toBe(true);
      expect(mockCreatePageInDoc).toHaveBeenCalledWith('ck_token', 'ws-1', 'doc-new-3', 'New Doc', '');
    });

    // ENG-1354: a 403 from ClickUp's own API was surfacing only Axios's generic
    // "Request failed with status code 403" — discarding ClickUp's actual
    // { err, ECODE } response body, which is the only thing that can distinguish
    // "our OAuth token lost write scope" from "the workspace admin restricted our
    // app" from "malformed request". This is the same workspace (xCures,
    // 9009113464) as two prior ClickUp incidents (ENG-10, ENG-89) that were each
    // re-investigated from a blank slate because the real error was never captured.
    it('should surface ClickUp\'s own error body (err + ECODE) on a 403 creating a root doc', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      const clickUpError: any = new Error('Request failed with status code 403');
      clickUpError.response = { status: 403, data: { err: 'Team not authorized', ECODE: 'OAUTH_027' } };
      mockCreateDoc.mockRejectedValue(clickUpError);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Team not authorized');
      expect(result.message).toContain('OAUTH_027');
    });

    it('should surface ClickUp\'s own error body on a 403 creating a nested page', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      const clickUpError: any = new Error('Request failed with status code 403');
      clickUpError.response = { status: 403, data: { err: 'Doc creation restricted for this app', ECODE: 'DOC_015' } };
      mockCreatePageInDoc.mockRejectedValue(clickUpError);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'Page Doc', 'content', 'user-123', 'parent-doc-99');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Doc creation restricted for this app');
      expect(result.message).toContain('DOC_015');
    });

    it('should fall back to the generic Axios message when ClickUp returns no response body', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockRejectedValue(new Error('Network Error'));

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Network Error');
    });

    // ENG-1892: each failure family is classified and carries status + body.
    it('classifies a 403 as a configuration error with HTTP status and reconnect guidance', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      const e: any = new Error('Request failed with status code 403');
      e.response = { status: 403, data: { err: 'Team not authorized', ECODE: 'OAUTH_027' } };
      mockCreateDoc.mockRejectedValue(e);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result).toMatchObject({ success: false, errorType: 'configuration', code: 403 });
      expect(result.message).toContain('HTTP 403');
      expect(result.message).toContain('Reconnect ClickUp');
    });

    it('classifies a 400 as invalid_parameter and includes a short ClickUp body when no err field exists', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      const e: any = new Error('Request failed with status code 400');
      e.response = { status: 400, data: { message: 'parent doc id malformed' } };
      mockCreatePageInDoc.mockRejectedValue(e);

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'Page', 'content', 'user-123', 'bad-parent');
      expect(result).toMatchObject({ success: false, errorType: 'invalid_parameter', code: 400 });
      expect(result.message).toContain('parent doc id malformed');
      expect(result.message).toContain('parent_doc_id');
    });

    it('classifies a generic Error with no HTTP response as runtime, never a bare message', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockRejectedValue(new Error('socket hang up'));

      const result = await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123');
      expect(result).toMatchObject({ success: false, errorType: 'runtime' });
      expect(result.message).toContain('Failed to create ClickUp document "New Doc"');
      expect(result.message).toContain('socket hang up');
    });

    it.each([
      [['', 'Doc', 'c', undefined], 'workspace_id'],
      [['ws-1', '  ', 'c', undefined], 'name'],
      [['ws-1', 'Doc', undefined, undefined], 'content'],
      [['ws-1', 'Doc', 'c', ''], 'parent_doc_id'],
    ])('rejects a malformed argument locally and names it (%j -> %s)', async (args: any[], param) => {
      const result = await (agentModeService as any).writeClickUpDoc(args[0], args[1], args[2], 'user-123', args[3]);
      expect(result).toMatchObject({ success: false, errorType: 'invalid_parameter' });
      expect(result.message).toContain(`"${param}"`);
      expect(mockGetAccessToken).not.toHaveBeenCalled();
    });

  });

  // ============================================
  // listKnowledgeBaseFiles - folder listing tests
  // ============================================

  describe('listKnowledgeBaseFiles - ClickUp folder listing', () => {
    beforeEach(() => {
      // No private KB tasks
      const { taskDb } = require('../services/db');
      taskDb.getTasksWithKnowledgeBase.mockResolvedValue([]);
      taskDb.getAllPublicKnowledgeBaseTasks.mockResolvedValue([]);
    });

    it('should include clickup-folder entries when folders exist', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([]);
      mockListSpaces.mockResolvedValue([{ id: 'sp-1', name: 'Engineering' }]);
      mockListFolders.mockResolvedValue([{ id: 'folder-42', name: 'AgentWeb' }]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);
      const folderEntries = result.knowledge_bases.filter((kb: any) => kb.type === 'clickup-folder');
      expect(folderEntries).toHaveLength(1);
      expect(folderEntries[0].identifier).toBe('clickup-folder:folder-42');
      expect(folderEntries[0].name).toContain('AgentWeb');
      expect(folderEntries[0].name).toContain('Engineering');
      expect(folderEntries[0].name).toContain('My Workspace');
    });

    it('should not add folder entries when no folders exist', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([]);
      mockListSpaces.mockResolvedValue([{ id: 'sp-1', name: 'Engineering' }]);
      mockListFolders.mockResolvedValue([]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      expect(result.success).toBe(true);
      const folderEntries = result.knowledge_bases.filter((kb: any) => kb.type === 'clickup-folder');
      expect(folderEntries).toHaveLength(0);
    });

    it('should continue gracefully when folder listing fails for a space', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'My Workspace' }]);
      mockListDocs.mockResolvedValue([]);
      mockListTasks.mockResolvedValue([]);
      mockListSpaces.mockResolvedValue([{ id: 'sp-1', name: 'Engineering' }]);
      mockListFolders.mockRejectedValue(new Error('Permission denied'));

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123');
      // Should not throw — folder errors are caught per-space
      expect(result.success).toBe(true);
      const folderEntries = result.knowledge_bases.filter((kb: any) => kb.type === 'clickup-folder');
      expect(folderEntries).toHaveLength(0);
    });
  });

  // ENG-1300: mirrors the "403s classify as auth/config end-to-end" blocks added
  // for Google Drive/Docs/Sheets — proves the numeric status now rides along on
  // the failure result so classifyToolErrorClass sees 'auth'/'config' instead of
  // the generic Error/bug fallback.
  describe('ENG-1300 — 403s classify as auth/config end-to-end', () => {
    const expectAuthConfig = (result: any) => {
      const classified = toolResultError(result);
      expect(classifyToolErrorClass(classified)).toBe('auth');
      expect(classifyToolFailureType(classifyToolErrorClass(classified))).toBe('config');
    };

    it('readClickUpSharedDoc', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockRejectedValue(makeAxiosError(403));
      expectAuthConfig(
        await (agentModeService as any).readClickUpSharedDoc('clickup:ws-1', 'My Doc', 'user-123')
      );
    });

    it('readClickUpTask', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockRejectedValue(makeAxiosError(403));
      expectAuthConfig(
        await (agentModeService as any).readClickUpTask('clickup-tasks:ws-1', 'My Task', 'user-123')
      );
    });

    it('writeClickUpDoc', async () => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockCreateDoc.mockRejectedValue(makeAxiosError(403));
      expectAuthConfig(
        await (agentModeService as any).writeClickUpDoc('ws-1', 'New Doc', 'content', 'user-123')
      );
    });
  });

  // ENG-3229: every task read used to download the whole workspace again, one request per
  // task included, so reading a handful of tasks used up the turn.
  describe('ENG-3229: ClickUp task reads and listings', () => {
    const task = (n: number) => ({ id: `task-${n}`, name: `Task ${n}`, description: '', status: 'open', assignees: [], dueDate: null, tags: [], priority: null, attachments: [], dateCreated: '1000', dateUpdated: '2000' });
    const files = [1, 2, 3].map((n) => ({ kb_identifier: 'clickup-tasks:ws-1', file_name: `Task ${n}` }));

    beforeEach(() => {
      mockGetAccessToken.mockResolvedValue('ck_token');
      mockGetWorkspaces.mockResolvedValue([{ id: 'ws-1', name: 'Test Workspace' }]);
      mockReadTaskContent.mockImplementation(async (_token: string, id: string) => `# ${id}`);
    });

    it('lists the workspace once for all the tasks of one read call, and again on the next call', async () => {
      mockListTasks.mockResolvedValue([task(1), task(2), task(3)]);

      const result = await (agentModeService as any).readKnowledgeBaseFiles(files, 'user-123');
      expect(result.files.map((f: any) => f.content)).toEqual(['# task-1', '# task-2', '# task-3']);
      expect(mockListTasks).toHaveBeenCalledTimes(1);

      await (agentModeService as any).readKnowledgeBaseFiles(files.slice(0, 1), 'user-123');
      expect(mockListTasks).toHaveBeenCalledTimes(2);
    });

    it('does not keep a failed task list for the next file of the call', async () => {
      mockListTasks.mockRejectedValueOnce(makeAxiosError(429)).mockResolvedValue([task(1), task(2), task(3)]);

      const result = await (agentModeService as any).readKnowledgeBaseFiles(files, 'user-123');
      expect(result.files.map((f: any) => f.success)).toEqual([false, true, true]);
      expect(mockListTasks).toHaveBeenCalledTimes(2);
    });

    it('still checks workspace access for every file', async () => {
      mockListTasks.mockResolvedValue([task(1)]);
      mockGetWorkspaces.mockResolvedValueOnce([{ id: 'ws-1', name: 'Test Workspace' }]).mockResolvedValue([]);

      const result = await (agentModeService as any).readKnowledgeBaseFiles([files[0], files[0]], 'user-123');
      expect(result.files.map((f: any) => f.success)).toEqual([true, false]);
    });

    it('lists tasks without claiming an attachment count it did not fetch', async () => {
      mockListTasks.mockResolvedValue([task(1)]);

      const result = await (agentModeService as any).listKnowledgeBaseFiles('user-123', { kb_type: 'clickup-tasks' });
      const kb = result.knowledge_bases.find((k: any) => k.type === 'clickup-tasks');
      expect(kb.files[0]).not.toHaveProperty('attachmentCount');
      expect(result.message).toContain('do not include custom field values or attachments');
    });
  });
});
