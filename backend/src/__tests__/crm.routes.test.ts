// Unit tests for CRM routes

// Mock server and templates controller FIRST before any imports
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../server', () => ({
  io: {
    to: jest.fn().mockReturnValue({
      emit: jest.fn(),
    }),
    emit: jest.fn(),
  },
  app: {},
}));

jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(),
  getTemplates: jest.fn(),
  getTemplate: jest.fn(),
  updateTemplate: jest.fn(),
  deleteTemplate: jest.fn(),
  publishTemplate: jest.fn(),
}));

// Mock AWS config to prevent real DynamoDB connections during tests
jest.mock('../config/aws', () => ({
  dynamodb: {
    get: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    put: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    update: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    delete: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    query: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
    scan: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
  },
}));

jest.mock('../services/enigmaCardRevenueEnrichment', () => ({
  isEnigmaEnrichmentEnabledForUser: jest.fn().mockReturnValue(false),
}));

import { Request, Response } from 'express';
import { crmDb, userDb, orgDb } from '../services/db';
import { isEnigmaEnrichmentEnabledForUser } from '../services/enigmaCardRevenueEnrichment';
import { settingsService } from '../services/settingsService';
import { resendService } from '../services/resendService';
import { agentModeService } from '../services/agentModeService';
import { createLLMService } from '../utils/llmService';
import { emailEventsDb } from '../services/emailEventsDb';
import { validateLeadEmailInBackground } from '../services/enrichSoLeadValidation';
import router from '../routes/crm';
import { buildLemlistMarker } from '../services/lemlistMarkers';

// Mock dependencies
jest.mock('../services/db', () => ({
  crmDb: {
    findAllLeadsByEmail: jest.fn().mockResolvedValue([]), // ENG-3401: the send-email route looks the address up for an undeliverable result
    getLeadListsByUserId: jest.fn(),
    createLeadList: jest.fn(),
    getLeadListById: jest.fn(),
    // ENG-3401: the email checks read list owners in one batch; answered from the getLeadListById mock each test sets.
    getLeadListOwners: jest.fn(async (ids: string[]) => {
      const { crmDb } = jest.requireMock('../services/db');
      return new Map(await Promise.all(ids.map(async (id) => [id, ((await crmDb.getLeadListById(id)) as any)?.userId || undefined] as const)));
    }),
    updateLeadList: jest.fn(),
    deleteLeadList: jest.fn(),
    getLeadsByListId: jest.fn(),
    getLeadsByICPFlag: jest.fn(),
    getLeadsByEngagedFlag: jest.fn(),
    getLeadsByStatus: jest.fn(),
    createLead: jest.fn(),
    getLeadById: jest.fn(),
    updateLead: jest.fn(),
    deleteLead: jest.fn(),
    batchCreateLeads: jest.fn(),
    getLeadEngagements: jest.fn(),
    addLeadEngagement: jest.fn(),
    updateLeadEngagement: jest.fn(),
    deleteLeadEngagement: jest.fn(),
    getLeadEngagementCount: jest.fn(),
    updateSearchQueryTemplates: jest.fn().mockResolvedValue({}),
  },
  taskDb: {
    getTaskById: jest.fn(),
  },
  subscriberDb: {
    getAllTaskSubscribers: jest.fn(),
  },
  userDb: {
    getUserById: jest.fn(),
  },
  orgDb: {
    getOrgById: jest.fn(),
    getOrgMembers: jest.fn(),
  },
}));

jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: {
    getEventsByEmailDomain: jest.fn(),
    getEventsByEmailDomainAndLeadEmail: jest.fn(),
  },
}));

jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    searchWeb: jest.fn(),
  },
}));

jest.mock('../utils/llmService', () => ({
  createLLMService: jest.fn(),
}));

// CAN-SPAM: the company mailing address (services/mailingAddress); none unless a test sets it.
const mockMailingAddress: { value: string | null } = { value: null };
jest.mock('../services/mailingAddress', () => ({
  ...jest.requireActual('../services/mailingAddress'),
  getMailingAddressOrNull: jest.fn(async () => mockMailingAddress.value),
  getMailingAddress: jest.fn(async () => mockMailingAddress.value),
}));

jest.mock('../services/settingsService', () => {
  const getSetting = jest.fn();
  // ENG-3401: the same stored value as getSetting, read consistently (a mailbox send checks its limit on it).
  return { settingsService: { getSetting, getSettingConsistent: (name: string) => getSetting(name), setSetting: jest.fn() } };
});

jest.mock('../services/resendService', () => ({
  resendService: {
    sendEmail: jest.fn(),
  }
}));

const mockGetEmailProvider = jest.fn();
jest.mock('../services/emailProviderService', () => ({
  getEmailProvider: (...args: any[]) => mockGetEmailProvider(...args),
  bootstrapEmailProviders: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/enrichSoLeadValidation', () => ({
  validateLeadEmailInBackground: jest.fn(),
  validateLeadsInBackground: jest.fn(),
}));

const mockUploadFileToS3 = jest.fn();
jest.mock('../utils/s3Utils', () => ({
  uploadFileToS3: (...args: any[]) => mockUploadFileToS3(...args),
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    // Mock authenticated user
    req.user = { userId: 'test-user-id', email: 'test@example.com' };
    next();
  },
  AuthenticatedRequest: {}
}));

describe('CRM Routes', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockNext: jest.Mock;

  beforeEach(() => {
    mockMailingAddress.value = null;
    jest.clearAllMocks();
    
    mockRequest = {
      user: { userId: 'test-user-id', email: 'test@example.com' },
      params: {},
      query: {},
      body: {},
    };
    
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    
    mockNext = jest.fn();
  });

  describe('GET /api/crm/lists', () => {
    it('should return all lead lists for the authenticated user', async () => {
      const mockLists = [
        { listId: 'list1', name: 'List 1', userId: 'test-user-id' },
        { listId: 'list2', name: 'List 2', userId: 'test-user-id' },
      ];
      
      (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue(mockLists);
      
      mockRequest.method = 'GET';
      mockRequest.url = '/lists';
      
      // Simulate route handler
      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.get);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.getLeadListsByUserId).toHaveBeenCalledWith('test-user-id');
      expect(mockResponse.json).toHaveBeenCalledWith(mockLists);
    });

    it('should return 401 if user is not authenticated', async () => {
      mockRequest.user = undefined;

      // The middleware would handle this, but we test the handler logic
      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.get);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(401);
    });

    // ENG-686 follow-up (found via live QA): this route pre-dated the
    // org-share model and unconditionally merged in every org member's
    // lists regardless of shareSettings.crm.enabled. It must now respect
    // the toggle the same way crmDb.getLeadListsForUser already does.
    describe('org-share fan-out honours crm.enabled (ENG-686 follow-up)', () => {
      const ownLists = [{ listId: 'own-1', name: 'Mine', userId: 'test-user-id' }];
      const memberLists = [{ listId: 'member-1', name: 'Theirs', userId: 'other-member' }];

      const getHandler = () => {
        const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.get);
        return (req: any, res: any) => handler!.route!.stack[0].handle(req, res, mockNext);
      };

      beforeEach(() => {
        (crmDb.getLeadListsByUserId as jest.Mock).mockImplementation((id: string) =>
          Promise.resolve(id === 'test-user-id' ? ownLists : memberLists)
        );
        (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([
          { userId: 'test-user-id' },
          { userId: 'other-member' },
        ]);
      });

      afterEach(() => {
        // jest.clearAllMocks() (outer beforeEach) clears call history but not
        // mockResolvedValue/mockImplementation — reset explicitly so these
        // org fixtures don't leak into unrelated tests later in this file.
        (userDb.getUserById as jest.Mock).mockReset();
        (orgDb.getOrgById as jest.Mock).mockReset();
        (orgDb.getOrgMembers as jest.Mock).mockReset();
      });

      it('a plain member sees only their own lists when crm.enabled is false', async () => {
        (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user-id', orgId: 'org-A' });
        (orgDb.getOrgById as jest.Mock).mockResolvedValue({
          orgId: 'org-A',
          ownerUserId: 'org-owner-id',
          shareSettings: { crm: { enabled: false, editors: [] } },
        });

        await getHandler()(mockRequest as Request, mockResponse as Response);

        expect(mockResponse.json).toHaveBeenCalledWith(ownLists);
      });

      it('the org owner still sees every member\'s lists when crm.enabled is false', async () => {
        (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user-id', orgId: 'org-A' });
        (orgDb.getOrgById as jest.Mock).mockResolvedValue({
          orgId: 'org-A',
          ownerUserId: 'test-user-id',
          shareSettings: { crm: { enabled: false, editors: [] } },
        });

        await getHandler()(mockRequest as Request, mockResponse as Response);

        const jsonArg = (mockResponse.json as jest.Mock).mock.calls[0][0];
        expect(jsonArg).toEqual(expect.arrayContaining([
          expect.objectContaining({ listId: 'own-1' }),
          expect.objectContaining({ listId: 'member-1', fromOrgMember: true }),
        ]));
      });

      it('a plain member sees every member\'s lists when crm.enabled is true (default)', async () => {
        (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user-id', orgId: 'org-A' });
        (orgDb.getOrgById as jest.Mock).mockResolvedValue({
          orgId: 'org-A',
          ownerUserId: 'org-owner-id',
          shareSettings: { crm: { enabled: true, editors: [] } },
        });

        await getHandler()(mockRequest as Request, mockResponse as Response);

        const jsonArg = (mockResponse.json as jest.Mock).mock.calls[0][0];
        expect(jsonArg).toEqual(expect.arrayContaining([
          expect.objectContaining({ listId: 'own-1' }),
          expect.objectContaining({ listId: 'member-1', fromOrgMember: true }),
        ]));
      });
    });
  });

  describe('POST /api/crm/lists', () => {
    it('should create a new lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'New List',
        description: 'Test description',
        userId: 'test-user-id',
        createdAt: new Date().toISOString(),
      };
      
      (crmDb.createLeadList as jest.Mock).mockResolvedValue(mockList);
      
      mockRequest.method = 'POST';
      mockRequest.url = '/lists';
      mockRequest.body = { name: 'New List', description: 'Test description' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.createLeadList).toHaveBeenCalledWith('test-user-id', 'New List', 'Test description', undefined, null, false, undefined, undefined, undefined, undefined);
      expect(mockResponse.status).toHaveBeenCalledWith(201);
      expect(mockResponse.json).toHaveBeenCalledWith(mockList);
    });

    it('should normalize alert events when creating a lead list', async () => {
      const mockList = {
        listId: 'list2',
        name: 'Alerts List',
        description: 'Alert description',
        userId: 'test-user-id',
        createdAt: new Date().toISOString(),
      };

      (crmDb.createLeadList as jest.Mock).mockResolvedValue(mockList);

      mockRequest.method = 'POST';
      mockRequest.url = '/lists';
      mockRequest.body = {
        name: 'Alerts List',
        description: 'Alert description',
        alertEvents: [' email.received ', 'EMAIL.CLICKED', 'email.received'],
      };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLeadList).toHaveBeenCalledWith(
        'test-user-id',
        'Alerts List',
        'Alert description',
        ['email.received', 'email.clicked'],
        null,
        false,
        undefined,
        undefined,
        undefined,
        undefined
      );
      expect(mockResponse.status).toHaveBeenCalledWith(201);
    });

    it('should return 400 if alertEvents is not an array', async () => {
      mockRequest.method = 'POST';
      mockRequest.url = '/lists';
      mockRequest.body = { name: 'Bad List', alertEvents: 'email.received' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'alertEvents must be an array' });
    });

    it('should return 400 if name is missing', async () => {
      mockRequest.body = { description: 'Test description' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'List name is required' });
    });

    it('should return 400 if name is empty string', async () => {
      mockRequest.body = { name: '   ' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 if listSenderId is not configured', async () => {
      mockRequest.method = 'POST';
      mockRequest.url = '/lists';
      mockRequest.body = {
        name: 'Bad Sender List',
        listSenderId: 'missing-sender',
      };

      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'sender-1', email: 'sender@example.com', fromName: 'Sender' }],
          defaultSenderId: 'sender-1',
        }),
      });

      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLeadList).not.toHaveBeenCalled();
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'listSenderId must reference a configured sender' });
    });

    it('should allow listSenderId when configured', async () => {
      const mockList = {
        listId: 'list3',
        name: 'PoC List',
        description: '',
        userId: 'test-user-id',
      };

      (crmDb.createLeadList as jest.Mock).mockResolvedValue(mockList);
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'sender-1', email: 'sender@example.com', fromName: 'Sender' }],
          defaultSenderId: 'sender-1',
        }),
      });

      mockRequest.method = 'POST';
      mockRequest.url = '/lists';
      mockRequest.body = { name: 'PoC List', listSenderId: 'sender-1' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists' && r.route?.methods?.post);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLeadList).toHaveBeenCalledWith(
        'test-user-id',
        'PoC List',
        undefined,
        undefined,
        'sender-1',
        false,
        undefined,
        undefined,
        undefined,
        undefined
      );
      expect(mockResponse.status).toHaveBeenCalledWith(201);
    });
  });

  describe('GET /api/crm/lists/:listId', () => {
    it('should return a specific lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      
      mockRequest.params = { listId: 'list1' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.get);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.getLeadListById).toHaveBeenCalledWith('list1');
      expect(mockResponse.json).toHaveBeenCalledWith(mockList);
    });

    it('should return 404 if list not found', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(null);
      
      mockRequest.params = { listId: 'nonexistent' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.get);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(404);
    });

    it('should return 403 if user does not own the list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'other-user-id',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      
      mockRequest.params = { listId: 'list1' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.get);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(403);
    });
  });

  describe('PUT /api/crm/lists/:listId', () => {
    it('should update a lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Updated List',
        userId: 'test-user-id',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({ ...mockList, name: 'Updated List' });
      
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { name: 'Updated List', displayFields: ['email', 'firstName'] };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        name: 'Updated List',
        displayFields: ['email', 'firstName'],
      });
    });

    it('keeps a stored alert address over 254 characters, and refuses a new one (ENG-3768)', async () => {
      const long = (letter: string) => `${letter.repeat(300)}@example.com`;
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id', alertCcEmails: [long('a')] };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue(mockList);
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      const save = (alertCcEmails: string[]) => {
        mockRequest.params = { listId: 'list1' };
        mockRequest.body = { name: 'New Name', alertCcEmails };
        return handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      };

      await save([long('a'), long('b')]);
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(crmDb.updateLeadList).not.toHaveBeenCalled();

      await save([long('A')]);
      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', { name: 'New Name', alertCcEmails: [long('a')] });
    });

    it('should normalize alert events when updating a lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Updated List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { alertEvents: [' Email.Received ', 'custom.linkedin', 'email.received'] };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        alertEvents: ['email.received', 'custom.linkedin'],
      });
    });

    it('should update sort config for a lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({
        ...mockList,
        sortConfig: { column: 'email', direction: 'desc' },
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { sortConfig: { column: 'email', direction: 'desc' } };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        sortConfig: { column: 'email', direction: 'desc' },
      });
    });

    it('should update engagedOnly for a lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: [],
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (userDb.getUserById as jest.Mock).mockResolvedValue({
        userId: 'test-user-id',
        emailDomain: 'example.com',
      });
      (emailEventsDb.getEventsByEmailDomain as jest.Mock).mockResolvedValue([]);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({
        ...mockList,
        engagedOnly: true,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { engagedOnly: true };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        engagedOnly: true,
      });
    });

    it('should return 400 if sortConfig direction is invalid', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { sortConfig: { column: 'email', direction: 'down' } };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 if displayFields is not an array', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { displayFields: 'not-an-array' };
      
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 if engagedOnly is not a boolean', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { engagedOnly: 'yes' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'engagedOnly must be a boolean' });
    });
  });

  describe('POST /api/crm/lists/:listId/leads', () => {
    it('should create a new lead', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.createLead as jest.Mock).mockResolvedValue(mockLead);
      
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {
        email: 'test@example.com',
        firstName: 'John',
        lastName: 'Doe',
      };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.createLead).toHaveBeenCalledWith('list1', mockRequest.body, 'manual');
      expect(mockResponse.status).toHaveBeenCalledWith(201);
      expect(mockResponse.json).toHaveBeenCalledWith(mockLead);
    });

    it('should return 400 if selectedSenderId is not configured', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'sender-1', email: 'sender@example.com', fromName: 'Sender' }],
          defaultSenderId: 'sender-1',
        }),
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {
        email: 'test@example.com',
        firstName: 'John',
        selectedSenderId: 'missing-sender',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLead).not.toHaveBeenCalled();
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'selectedSenderId must reference a configured sender' });
    });

    it('converts body.attribution into firstTouch + lastTouch, strips envelope', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.createLead as jest.Mock).mockResolvedValue({
        leadId: 'lead1',
        listId: 'list1',
        email: 'attr@example.com',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {
        email: 'attr@example.com',
        firstName: 'Ada',
        attribution: {
          timestamp: '2026-04-19T10:00:00.000Z',
          utm: { source: 'meta', medium: 'cpc', campaign: 'spring-2026' },
          landingUrl: 'https://agentweb.pro/?utm_source=meta',
        },
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLead).toHaveBeenCalledWith(
        'list1',
        expect.objectContaining({
          email: 'attr@example.com',
          firstName: 'Ada',
          firstTouch: expect.objectContaining({
            utm: expect.objectContaining({ source: 'meta', medium: 'cpc' }),
          }),
          lastTouch: expect.objectContaining({
            utm: expect.objectContaining({ source: 'meta' }),
          }),
        }), 'manual'
      );
      // Envelope stripped so createLead doesn't see an unknown `attribution` key
      const call = (crmDb.createLead as jest.Mock).mock.calls[0][1];
      expect('attribution' in call).toBe(false);
      expect('utm' in call).toBe(false);
    });

    it('leaves firstTouch/lastTouch absent when no attribution is posted', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.createLead as jest.Mock).mockResolvedValue({
        leadId: 'lead1',
        listId: 'list1',
        email: 'plain@example.com',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { email: 'plain@example.com' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const call = (crmDb.createLead as jest.Mock).mock.calls[0][1];
      expect(call.firstTouch).toBeUndefined();
      expect(call.lastTouch).toBeUndefined();
    });

    // ENG-2322: createLead's duplicate-email pre-check throws a typed error. For the owner's own
    // create that is a conflict (409 + the existing leadId), not a 500 server failure.
    const postCreate = async () => {
      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.post
      );
      await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
    };

    it('returns 409 with the existing leadId and the unchanged message on a duplicate email', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
      const message = 'Lead with email "dup@example.com" already exists in this list';
      (crmDb.createLead as jest.Mock).mockRejectedValue(
        Object.assign(new Error(message), { duplicateEmail: true, existingLead: { leadId: 'lead_existing', email: 'dup@example.com' } }),
      );
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { email: 'dup@example.com' };

      await postCreate();

      expect(mockResponse.status).toHaveBeenCalledWith(409);
      expect(mockResponse.json).toHaveBeenCalledWith({ message, duplicate: true, leadId: 'lead_existing' });
    });

    it('still returns 500 for a non-duplicate createLead failure', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
      (crmDb.createLead as jest.Mock).mockRejectedValue(new Error('dynamo down'));
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { email: 'x@example.com' };

      await postCreate();

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'dynamo down' });
    });
  });

  describe('PUT /api/crm/lists/:listId/leads/:leadId', () => {
    it('should return 400 if selectedSenderId is not configured', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'sender-1', email: 'sender@example.com', fromName: 'Sender' }],
          defaultSenderId: 'sender-1',
        }),
      });

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        selectedSenderId: 'missing-sender',
      };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/:leadId' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLead).not.toHaveBeenCalled();
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'selectedSenderId must reference a configured sender' });
    });

    it('triggers background email validation when email is updated', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      const updatedLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'new@example.com',
      };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(updatedLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = { email: 'new@example.com' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', expect.objectContaining({ email: 'new@example.com' }));
      expect(validateLeadEmailInBackground).toHaveBeenCalledWith('list1', 'lead1', 'new@example.com', 'test-user-id');
      expect(mockResponse.json).toHaveBeenCalledWith(updatedLead);
    });
  });

  describe('POST /api/crm/lists/:listId/leads/match-icps', () => {
    const findMatchIcpsPostHandler = () => router.stack.find((r: any) =>
      r.route?.path === '/lists/:listId/leads/match-icps' && r.route?.methods?.post
    );

    it('should use gpt-5.4 for ICP matching (gpt-5.2-chat is Azure-deprecated since 2026-06-29)', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (userDb.getUserById as jest.Mock).mockResolvedValue({
        userId: 'test-user-id',
        marketStrategy: {
          businessOverview: 'B2B SaaS',
          icp: [
            {
              title: 'SaaS founders',
              description: 'Early-stage SaaS founders',
              valueProposition: 'Automation',
            },
          ],
        },
      });
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: [
          {
            leadId: 'lead1',
            firstName: 'John',
            lastName: 'Doe',
            email: 'john@example.com',
            company: 'Acme',
            title: 'Founder',
          },
        ],
        lastEvaluatedKey: null,
      });

      const mockLlmService = {
        generateJSONContent: jest.fn().mockResolvedValue([
          {
            index: 1,
            isMatch: true,
            score: 88,
            reason: 'Founder aligns with ICP.',
          },
        ]),
      };
      (createLLMService as jest.Mock).mockReturnValue(mockLlmService);

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'match' };
      mockRequest.body = {};

      const handler = findMatchIcpsPostHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(createLLMService).toHaveBeenCalledWith('gpt-5.4', 1);
      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', {
        icpMatch: {
          isMatch: true,
          score: 88,
          reason: 'Founder aligns with ICP.',
          matchedAt: expect.any(String),
        },
      });
      expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        processedCount: 1,
      }));
    });
  });

  describe('POST /api/crm/lists/:listId/leads/enrich-web', () => {
    const findEnrichWebPostHandler = () => router.stack.find((r: any) =>
      r.route?.path === '/lists/:listId/leads/enrich-web' && r.route?.methods?.post
    );

    const mockPreview = jest.fn();
    const mockExecute = jest.fn();

    jest.mock('../services/crmEnrichmentService', () => ({
      CrmEnrichmentService: jest.fn().mockImplementation(() => ({
        preview: mockPreview,
        execute: mockExecute,
      })),
    }));

    it('should return preview counts', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockPreview.mockResolvedValue({
        totalLeads: 3,
        leadsToProcess: 1,
        alreadyEnriched: 1,
        samples: [{ leadId: 'lead1', lead: { email: 'a@test.com' }, enrichedFields: { web_company_info: 'Info' } }],
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'preview' };
      mockRequest.body = { forceEnrich: false };

      const handler = findEnrichWebPostHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        totalLeads: 3,
        leadsToProcess: 1,
        alreadyEnrichedCount: 1,
      }));
    });

    it('should delegate to CrmEnrichmentService.execute for enrich mode', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockExecute.mockResolvedValue({
        processedCount: 3,
        failedCount: 1,
        totalToProcess: 4,
        failureBreakdown: { searchWebFailed: 1, linkedinFailed: 0, llmOrParseFailed: 0, updateFailed: 0 },
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'enrich' };
      mockRequest.body = { socketId: 'sock-1', forceEnrich: true };

      const handler = findEnrichWebPostHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        processedCount: 3,
        failedCount: 1,
      }));
    });

    it('should persist config after preview mode', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', userId: 'test-user-id' });
      (crmDb.updateSearchQueryTemplates as jest.Mock).mockResolvedValue({});
      mockPreview.mockResolvedValue({
        totalLeads: 2,
        leadsToProcess: 2,
        alreadyEnriched: 0,
        samples: [],
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'preview' };
      mockRequest.body = {
        instruction: 'Find company info',
        outputFields: ['company_info'],
        sources: ['web_search', 'linkedin'],
        webSearchTemplate: '{{company}} overview',
        linkedinSearchTemplate: '{{firstName}} {{company}}',
        sourcesPerField: { company_info: ['web_search'] },
      };

      const handler = findEnrichWebPostHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      // Allow fire-and-forget promise to settle
      await Promise.resolve();

      expect(crmDb.updateSearchQueryTemplates).toHaveBeenCalledWith(
        'list1',
        {},
        { company_info: ['web_search'] },
        'Find company info',
        ['company_info'],
        '{{company}} overview',
        '{{firstName}} {{company}}',
        ['web_search', 'linkedin'],
        undefined,
      );
    });

    it('should persist config after enrich mode', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', userId: 'test-user-id' });
      (crmDb.updateSearchQueryTemplates as jest.Mock).mockResolvedValue({});
      mockExecute.mockResolvedValue({
        processedCount: 1,
        failedCount: 0,
        totalToProcess: 1,
        failureBreakdown: { searchWebFailed: 0, linkedinFailed: 0, llmOrParseFailed: 0, updateFailed: 0 },
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'enrich' };
      mockRequest.body = {
        instruction: 'Find funding data',
        outputFields: ['funding_stage'],
        sources: ['web_search'],
      };

      const handler = findEnrichWebPostHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      await Promise.resolve();

      expect(crmDb.updateSearchQueryTemplates).toHaveBeenCalledWith(
        'list1',
        {},
        undefined,
        'Find funding data',
        ['funding_stage'],
        undefined,
        undefined,
        ['web_search'],
        undefined,
      );
    });
  });

  describe('GET /api/crm/lists/:listId/leads', () => {
    it('should return leads with pagination', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLeads = [
        { leadId: 'lead1', email: 'test1@example.com' },
        { leadId: 'lead2', email: 'test2@example.com' },
      ];
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 5,
        last7Days: 2,
      });
      
      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50' };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(crmDb.getLeadsByListId).toHaveBeenCalled();
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('should filter leads server-side when search query is provided', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      const mockLeads = [
        {
          leadId: 'lead1',
          email: 'john@example.com',
          firstName: 'John',
          lastName: 'Doe',
          company: 'Alpha Co',
          customFields: { role: 'Founder' },
        },
        {
          leadId: 'lead2',
          email: 'jane@example.com',
          firstName: 'Jane',
          lastName: 'Smith',
          company: 'Beta Co',
          customFields: { role: 'Designer' },
        },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 0,
        last7Days: 0,
        totalAllMessages: 0,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50', search: 'alpha' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          leads: expect.arrayContaining([
            expect.objectContaining({ leadId: 'lead1' }),
          ]),
          totalFilteredCount: 1,
        })
      );

      const responsePayload = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(responsePayload.leads).toHaveLength(1);
      expect(responsePayload.leads[0].leadId).toBe('lead1');
    });

    it('should match search query against custom field keys and values', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      const mockLeads = [
        {
          leadId: 'lead1',
          email: 'john@example.com',
          customFields: { Industry: 'SaaS' },
        },
        {
          leadId: 'lead2',
          email: 'jane@example.com',
          customFields: { Title: 'Designer' },
        },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 0,
        last7Days: 0,
        totalAllMessages: 0,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50', search: 'industry' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const responsePayload = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(responsePayload.leads).toHaveLength(1);
      expect(responsePayload.leads[0].leadId).toBe('lead1');
      expect(responsePayload.totalFilteredCount).toBe(1);
    });

    it('should filter leads server-side when engagedOnly is enabled', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
        engagedOnly: true,
      };

      const mockLeads = [
        { leadId: 'lead1', email: 'engaged@example.com', engagements: [] },
        { leadId: 'lead2', email: 'cold@example.com', engagements: [] },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadsByEngagedFlag as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (userDb.getUserById as jest.Mock).mockResolvedValue({
        userId: 'test-user-id',
        emailDomain: 'example.com',
      });
      (emailEventsDb.getEventsByEmailDomain as jest.Mock).mockResolvedValue([
        {
          eventType: 'email.clicked',
          leadEmail: 'engaged@example.com',
          data: {},
        },
      ]);
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 1,
        last7Days: 1,
        totalAllMessages: 1,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const responsePayload = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(responsePayload.leads).toHaveLength(1);
      expect(responsePayload.leads[0].leadId).toBe('lead1');
      expect(responsePayload.totalFilteredCount).toBe(1);
      expect(emailEventsDb.getEventsByEmailDomain).toHaveBeenCalledWith('example.com');
      expect(emailEventsDb.getEventsByEmailDomain).toHaveBeenCalledWith('linkedin-list1');
    });
  });

  describe('POST /api/crm/lists/:listId/leads/import', () => {
    it('should import leads from CSV', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const csvContent = 'email,firstName,lastName\njohn@example.com,John,Doe';
      const mockFile = {
        buffer: Buffer.from(csvContent),
        originalname: 'leads.csv',
        mimetype: 'text/csv',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue({
        successCount: 1,
        mergedCount: 0,
        errorCount: 0,
        errors: [],
      });
      
      // Setup proper request for multer middleware
      mockRequest.params = { listId: 'list1' };
      mockRequest.file = mockFile as any;
      mockRequest.headers = {
        'content-type': 'multipart/form-data',
      } as any;
      mockRequest.body = {};
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/import' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        // Skip multer middleware and call the route handler directly
        // Find the actual route handler (not the multer middleware)
        const routeHandler = handler.route.stack.find((layer: any) => 
          layer.name !== 'multerMiddleware' && typeof layer.handle === 'function'
        );
        if (routeHandler) {
          // Manually set file on request to simulate multer
          (mockRequest as any).file = mockFile;
          await routeHandler.handle(mockRequest as Request, mockResponse as Response, mockNext);
        }
      }
      
      expect(crmDb.batchCreateLeads).toHaveBeenCalled();
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          successCount: 1,
          mergedCount: 0,
        })
      );
    });

    it('should return 400 if no file is provided', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      
      mockRequest.params = { listId: 'list1' };
      mockRequest.file = undefined;
      mockRequest.headers = {
        'content-type': 'multipart/form-data',
      } as any;
      mockRequest.body = {};
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/import' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        // Skip multer middleware and call the route handler directly
        const routeHandler = handler.route.stack.find((layer: any) => 
          layer.name !== 'multerMiddleware' && typeof layer.handle === 'function'
        );
        if (routeHandler) {
          // Manually set file to undefined to simulate no file
          (mockRequest as any).file = undefined;
          await routeHandler.handle(mockRequest as Request, mockResponse as Response, mockNext);
        }
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });
  });

  describe('GET /api/crm/sender-emails', () => {
    it('should return sender emails configuration', async () => {
      const mockSetting = {
        settingName: 'crm_sender_emails_test-user-id',
        settingValue: JSON.stringify({
          senders: [
            { id: '1', email: 'sender@example.com', fromName: 'Sender Name' },
          ],
          defaultSenderId: '1',
        }),
      };
      
      (settingsService.getSetting as jest.Mock).mockResolvedValue(mockSetting);
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sender-emails' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(settingsService.getSetting).toHaveBeenCalledWith('crm_sender_emails_test-user-id');
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('should return empty configuration if not set', async () => {
      (settingsService.getSetting as jest.Mock).mockResolvedValue(null);
      (userDb.getUserById as jest.Mock).mockResolvedValue({ connected_accounts: [] });

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith({
        senders: [],
        defaultSenderId: null,
        defaultLinkedInAccountId: null,
        connectedGmailAccounts: [],
        connectedEmailAccounts: [],
      });
    });

    it('should include defaultLinkedInAccountId from stored config', async () => {
      const mockSetting = {
        settingName: 'crm_sender_emails_test-user-id',
        settingValue: JSON.stringify({
          senders: [],
          defaultSenderId: null,
          defaultLinkedInAccountId: 'linkedin-acc-42',
        }),
      };
      (settingsService.getSetting as jest.Mock).mockResolvedValue(mockSetting);

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ defaultLinkedInAccountId: 'linkedin-acc-42' })
      );
    });
  });

  describe('POST /api/crm/sender-emails', () => {
    it('should save sender emails configuration', async () => {
      const senders = [
        { id: '1', email: 'sender@example.com', fromName: 'Sender Name', notes: 'Test notes' },
      ];

      (settingsService.setSetting as jest.Mock).mockResolvedValue(undefined);

      mockRequest.body = {
        senders,
        defaultSenderId: '1',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(settingsService.setSetting).toHaveBeenCalled();
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('should save defaultLinkedInAccountId when provided', async () => {
      (settingsService.setSetting as jest.Mock).mockResolvedValue(undefined);

      mockRequest.body = {
        senders: [{ id: '1', email: 'sender@example.com', fromName: 'Sender' }],
        defaultSenderId: '1',
        defaultLinkedInAccountId: 'li-acc-xyz',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(settingsService.setSetting).toHaveBeenCalled();
      const savedConfig = JSON.parse((settingsService.setSetting as jest.Mock).mock.calls[0][1]);
      expect(savedConfig.defaultLinkedInAccountId).toBe('li-acc-xyz');
    });

    it('should return 400 if defaultLinkedInAccountId is not a string', async () => {
      mockRequest.body = {
        senders: [{ id: '1', email: 'sender@example.com', fromName: 'Sender' }],
        defaultLinkedInAccountId: 12345,
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 if senders is not an array', async () => {
      mockRequest.body = {
        senders: 'not-an-array',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 400 if sender is missing email or fromName', async () => {
      mockRequest.body = {
        senders: [{ email: 'test@example.com' }], // missing fromName
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sender-emails' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    describe('ENG-266 friction fix: an unrelated stale sender must not block adding a new one', () => {
      const findHandler = () =>
        router.stack.find((r: any) => r.route?.path === '/sender-emails' && r.route?.methods?.post);

      // A sender already persisted with a connectedAccountId that no longer
      // resolves to any connected account (e.g. the account was disconnected,
      // or never actually existed) — this is the exact shape that blocked a
      // real "Use as Sender" click on test-env1.
      const brokenStoredGmailSender = {
        id: 'broken-1',
        email: 'ghost@argusoft.com',
        fromName: 'Ghost',
        senderType: 'gmail',
        connectedAccountId: 'ghost@argusoft.com',
        gmailAccountId: 'ghost@argusoft.com',
      };

      it('FAIL: still rejects the save if the broken sender is itself modified in this request', async () => {
        (settingsService.getSetting as jest.Mock).mockResolvedValue({
          settingValue: JSON.stringify({ senders: [brokenStoredGmailSender], defaultSenderId: null }),
        });

        mockRequest.body = {
          senders: [{ ...brokenStoredGmailSender, fromName: 'Ghost (edited)' }], // touched -> must re-validate
        };

        const handler = findHandler();
        if (handler && handler.route) {
          await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        }

        expect(mockResponse.status).toHaveBeenCalledWith(400);
      });

      it('FAIL: still rejects a genuinely new invalid sender even when the stale one is grandfathered', async () => {
        (settingsService.getSetting as jest.Mock).mockResolvedValue({
          settingValue: JSON.stringify({ senders: [brokenStoredGmailSender], defaultSenderId: null }),
        });

        mockRequest.body = {
          senders: [
            brokenStoredGmailSender, // unchanged -> grandfathered
            { id: 'new-1', email: 'new@baldwin.com', fromName: 'New', senderType: 'outlook', connectedAccountId: 'does-not-exist' },
          ],
        };

        const handler = findHandler();
        if (handler && handler.route) {
          await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        }

        expect(mockResponse.status).toHaveBeenCalledWith(400);
      });

      it('SUCCESS: saves when a new valid sender is added alongside an untouched broken one', async () => {
        (settingsService.getSetting as jest.Mock).mockResolvedValue({
          settingValue: JSON.stringify({ senders: [brokenStoredGmailSender], defaultSenderId: null }),
        });
        (settingsService.setSetting as jest.Mock).mockResolvedValue(undefined);
        (userDb.getUserById as jest.Mock).mockResolvedValue({
          connected_accounts: [
            { platform: 'outlook', account_id: 'newnetlify@outlook.com', config: { email: 'newnetlify@outlook.com' } },
          ],
        });

        mockRequest.body = {
          senders: [
            brokenStoredGmailSender, // unchanged -> grandfathered, does NOT block the save
            {
              id: 'new-1',
              email: 'newnetlify@outlook.com',
              fromName: 'New Netlify',
              senderType: 'outlook',
              connectedAccountId: 'newnetlify@outlook.com',
            },
          ],
        };

        const handler = findHandler();
        if (handler && handler.route) {
          await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        }

        expect(mockResponse.status).not.toHaveBeenCalledWith(400);
        expect(settingsService.setSetting).toHaveBeenCalled();
      });
    });
  });

  describe('POST /api/crm/lists/:listId/leads/:leadId/send-email', () => {
    beforeEach(() => {
      // ENG-3401: the sender's domain is the account's own.
      (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user-id', emailDomains: [{ domain: 'example.com' }] });
    });

    it('should send email and remove draft', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'lead@example.com',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...mockLead, emailDraft: null });
      
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Test Subject',
        htmlContent: '<p>Test content</p>',
      };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      // CAN-SPAM: a send to a lead from the lead panel now carries that lead's signed unsubscribe link (the standard footer) and its one-click headers,
      // as Emma's sends to a lead do (ENG-3401); this replaces ENG-2367's "no headers on one-off sends", from when they carried no link at all.
      expect(resendService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        from: 'Sender Name <sender@example.com>',
        to: 'lead@example.com',
        subject: 'Test Subject',
        html: expect.stringMatching(/^<p>Test content<\/p><div style=\"text-align:center;margin-top:40px;[^\"]*\"><a href=\"https:\/\/app\.agentweb\.pro\/crm-unsubscribe\?listId=list1&leadId=lead1&[^\"]+\" style=\"color:#999;\">Unsubscribe<\/a> from future emails<\/div>$/),
        headers: { 'List-Unsubscribe': expect.stringContaining('/lists/list1/leads/lead1/'), 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }));
      expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ mailingAddressMissing: true, note: expect.stringContaining('CAN-SPAM') }));
      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', { emailDraft: null });
      expect(mockResponse.json).toHaveBeenCalled();
    });

    describe('ENG-673 — a do-not-contact lead is never emailed', () => {
      const run = async (path: string, body: Record<string, unknown>) => {
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
        (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
        (crmDb.updateLead as jest.Mock).mockResolvedValue({});
        mockRequest.params = { listId: 'list1', leadId: 'lead1' };
        mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'Subject', htmlContent: '<p>Hi</p>', ...body };
        const handler = router.stack.find((r: any) => r.route?.path === path && r.route?.methods?.post);
        await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      };
      const blocked = [
        ['contactStatus do-not-contact', { contactStatus: 'do-not-contact' }],
        ['contactStatus unsubscribed', { contactStatus: 'unsubscribed' }],
        ['the legacy unsubscribed flag', { unsubscribedFromGroupEmail: true }],
      ] as const;
      for (const path of ['/lists/:listId/leads/:leadId/send-email', '/lists/:listId/leads/:leadId/reply-email']) {
        it.each(blocked)(`${path} refuses with 409 and sends nothing: %s`, async (_l, status) => {
          (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com', linkedin: 'https://www.linkedin.com/in/x', ...status });
          await run(path, { messageId: 'm1' });
          expect(mockResponse.status).toHaveBeenCalledWith(409);
          expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'do_not_contact' }));
          expect(resendService.sendEmail).not.toHaveBeenCalled();
        });
      }
      it('the Smartlead confirmation cannot override it', async () => {
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com', contactStatus: 'do-not-contact', system: { smartlead_77: { state: 'pushed', pushedAt: 'x', runId: 'r', pushedBy: 'u' } } });
        await run('/lists/:listId/leads/:leadId/send-email', { confirmPushedToSmartlead: true });
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'do_not_contact' }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
      });
      it('an active lead is still emailed', async () => {
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com', contactStatus: 'active' });
        await run('/lists/:listId/leads/:leadId/send-email', {});
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });
    });

    describe('ENG-3401 — an address email validation found undeliverable is not sent to', () => {
      const send = async (lead: Record<string, unknown>, copies: Array<Record<string, unknown>> = [], lookupError?: Error) => {
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com', ...lead });
        if (lookupError) (crmDb.findAllLeadsByEmail as jest.Mock).mockRejectedValue(lookupError);
        else (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue(copies);
        (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
        (crmDb.updateLead as jest.Mock).mockResolvedValue({});
        mockRequest.params = { listId: 'list1', leadId: 'lead1' };
        mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'Subject', htmlContent: '<p>Hi</p>' };
        const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post);
        await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      };
      const undeliverable = { customFields: { email_validation: { status: 'undeliverable' } } };
      afterEach(() => { (crmDb.findAllLeadsByEmail as jest.Mock).mockReset().mockResolvedValue([]); }); // a lookup failure set here must not leak into the next test

      it('refuses with 409 and sends nothing (the lead\'s own result)', async () => {
        await send(undeliverable, [{ leadId: 'lead1', listId: 'list1', userId: 'test-user-id', email: 'lead@example.com', ...undeliverable }]);
        expect(mockResponse.status).toHaveBeenCalledWith(409);
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'undeliverable' }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
        expect(crmDb.updateLead).not.toHaveBeenCalled(); // the draft is kept
      });

      it('refuses when another copy of the address in another list was found undeliverable more recently', async () => {
        await send({}, [{ leadId: 'other', listId: 'list2', userId: 'test-user-id', email: 'lead@example.com', customFields: { email_validation: { status: 'undeliverable', checkedAt: '2026-12-15T00:00:00Z' } } }]);
        expect(mockResponse.status).toHaveBeenCalledWith(409);
        expect(resendService.sendEmail).not.toHaveBeenCalled();
      });

      it('an address nobody has validated yet is still sent by the person pressing Send', async () => {
        await send({});
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });

      it('does not send when the lookup fails', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await send({}, [], new Error('dynamo'));
        expect(mockResponse.status).toHaveBeenCalledWith(503);
        expect(resendService.sendEmail).not.toHaveBeenCalled();
      });
    });

    describe('ENG-673 — a lead pushed to Smartlead', () => {
      const pushedLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com', system: { smartlead_77: { state: 'pushed', pushedAt: 'x', runId: 'r', payloadHash: 'h' } } };
      const send = async (body: Record<string, unknown> = {}) => {
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
        (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
        (crmDb.updateLead as jest.Mock).mockResolvedValue({});
        mockRequest.params = { listId: 'list1', leadId: 'lead1' };
        mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'Subject', htmlContent: '<p>Hi</p>', ...body };
        const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post);
        await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      };

      it('asks for confirmation before sending by hand, and sends nothing until it is given', async () => {
        (crmDb.getLeadById as jest.Mock).mockResolvedValue(pushedLead);
        await send();
        expect(mockResponse.status).toHaveBeenCalledWith(409);
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pushed_to_smartlead' }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
      });

      it('sends once the person confirms', async () => {
        (crmDb.getLeadById as jest.Mock).mockResolvedValue(pushedLead);
        await send({ confirmPushedToSmartlead: true });
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });

      it('does not ask for a lead whose marker was released', async () => {
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ ...pushedLead, system: { smartlead_77: { ...pushedLead.system.smartlead_77, state: 'released' } } });
        await send();
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });
    });

    describe('a lead in a Lemlist campaign', () => {
      const CAMPAIGN = 'cam_abcd1234';
      const signed = (email: string, state: 'pushed' | 'released' = 'pushed') => buildLemlistMarker({ campaignId: CAMPAIGN, accountId: 'lemlist-u1', email, state });
      // What a list editor can write into `system` without the server secret, or by copying a real marker somewhere it was not written for.
      const forged = (email: string): Array<[string, Record<string, unknown>]> => [
        ['unsigned', { [`lemlist_${CAMPAIGN}`]: { state: 'pushed', accountId: 'lemlist-u1', email, pushedAt: '2026-12-09T00:00:00.000Z' } }],
        ['wrongly signed', { [`lemlist_${CAMPAIGN}`]: { ...signed(email), sig: 'a'.repeat(64) } }],
        ['copied from another contact', { [`lemlist_${CAMPAIGN}`]: signed('someone.else@acme.io') }],
        ['moved to another campaign', { lemlist_cam_zzzz9999: signed(email) }],
        ['edited from released to pushed', { [`lemlist_${CAMPAIGN}`]: { ...signed(email, 'released'), state: 'pushed' } }],
      ];
      const savedMarkerSecret = process.env.LEMLIST_MARKER_SECRET;
      beforeAll(() => { process.env.LEMLIST_MARKER_SECRET = 'own-sender-test-secret'; });
      afterAll(() => { if (savedMarkerSecret === undefined) delete process.env.LEMLIST_MARKER_SECRET; else process.env.LEMLIST_MARKER_SECRET = savedMarkerSecret; });

      const send = async (system: Record<string, unknown>, body: Record<string, unknown> = {}) => {
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'L', userId: 'test-user-id' });
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com', system });
        (resendService.sendEmail as jest.Mock).mockReset().mockResolvedValue({ id: 'email-id-123' });
        (crmDb.updateLead as jest.Mock).mockResolvedValue({});
        (mockResponse.status as jest.Mock).mockClear();
        (mockResponse.json as jest.Mock).mockClear();
        mockRequest.params = { listId: 'list1', leadId: 'lead1' };
        mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'Subject', htmlContent: '<p>Hi</p>', ...body };
        const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post);
        await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      };
      const mine = () => ({ [`lemlist_${CAMPAIGN}`]: signed('lead@example.com') });

      it('asks for confirmation before sending by hand, and sends once the person confirms', async () => {
        await send(mine());
        expect(mockResponse.status).toHaveBeenCalledWith(409);
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pushed_to_lemlist', message: expect.stringContaining('Lemlist campaign') }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
        await send(mine(), { confirmPushedToLemlist: true });
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });

      it('the Smartlead confirmation does not stand in for it, and each is asked for when a lead is in both', async () => {
        await send(mine(), { confirmPushedToSmartlead: true });
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pushed_to_lemlist' }));
        const both = { ...mine(), smartlead_77: { state: 'pushed', pushedAt: 'x', runId: 'r', payloadHash: 'h' } };
        await send(both, { confirmPushedToLemlist: true });
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pushed_to_smartlead' }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
        await send(both, { confirmPushedToLemlist: true, confirmPushedToSmartlead: true });
        expect(resendService.sendEmail).toHaveBeenCalledTimes(1);
      });

      it('does not ask for a released or forged marker', async () => {
        for (const [what, system] of [['released', { [`lemlist_${CAMPAIGN}`]: signed('lead@example.com', 'released') }], ...forged('lead@example.com')] as Array<[string, Record<string, unknown>]>) {
          await send(system);
          expect([what, (resendService.sendEmail as jest.Mock).mock.calls.length]).toEqual([what, 1]);
        }
      });
    });

    it('should send email with text content', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'lead@example.com',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...mockLead, emailDraft: null });
      
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Test Subject',
        textContent: 'Plain text content without HTML',
      };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(resendService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        from: 'Sender Name <sender@example.com>',
        to: 'lead@example.com',
        subject: 'Test Subject',
        text: expect.stringMatching(/^Plain text content without HTML\n\n--\nUnsubscribe: https:\/\/app\.agentweb\.pro\/crm-unsubscribe\?listId=list1&leadId=lead1&\S+\n$/),
        headers: { 'List-Unsubscribe': expect.stringContaining('/lists/list1/leads/lead1/'), 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }));
      expect((resendService.sendEmail as jest.Mock).mock.calls[0][0].html).toBeUndefined();
      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', { emailDraft: null });
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('should send email with both HTML and text content', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'lead@example.com',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...mockLead, emailDraft: null });
      
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Test Subject',
        htmlContent: '<p>HTML content</p>',
        textContent: 'Plain text content',
      };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(resendService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        from: 'Sender Name <sender@example.com>',
        to: 'lead@example.com',
        subject: 'Test Subject',
        html: expect.stringMatching(/^<p>HTML content<\/p><div style=\"text-align:center;margin-top:40px;[^\"]*\"><a href=\"https:\/\/app\.agentweb\.pro\/crm-unsubscribe\?listId=list1&leadId=lead1&[^\"]+\" style=\"color:#999;\">Unsubscribe<\/a> from future emails<\/div>$/),
        text: expect.stringMatching(/^Plain text content\n\n--\nUnsubscribe: https:\/\/app\.agentweb\.pro\/crm-unsubscribe\?listId=list1&leadId=lead1&\S+\n$/),
        headers: { 'List-Unsubscribe': expect.stringContaining('/lists/list1/leads/lead1/'), 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }));
    });

    it('CAN-SPAM: when the unsubscribe link cannot be prepared, nothing is sent (503) and the draft is kept', async () => {
      const failing = jest.spyOn(require('../services/directSendUnsubscribe'), 'outreachFooterForLead').mockRejectedValue(new Error('boom'));
      try {
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'Test List', userId: 'test-user-id' });
        (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com' });
        mockRequest.params = { listId: 'list1', leadId: 'lead1' };
        mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'S', htmlContent: '<p>Hi</p>' };
        const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post);
        await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        expect(mockResponse.status).toHaveBeenCalledWith(503);
        expect(mockResponse.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'unsubscribe_unavailable' }));
        expect(resendService.sendEmail).not.toHaveBeenCalled();
        expect(crmDb.updateLead).not.toHaveBeenCalled();
      } finally {
        failing.mockRestore();
      }
    });

    it('CAN-SPAM: with a company mailing address, both parts carry it next to the link and the answer has no missing-address note', async () => {
      mockMailingAddress.value = 'Acme <Inc>\n1 Main St, Austin TX';
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', name: 'Test List', userId: 'test-user-id' });
      (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead1', listId: 'list1', email: 'lead@example.com' });
      (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'email-id-123' });
      (crmDb.updateLead as jest.Mock).mockResolvedValue({});
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = { senderEmail: 'sender@example.com', senderName: 'Sender Name', subject: 'S', htmlContent: '<p>Hi</p>', textContent: 'Hi' };
      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post);
      await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      const sent = (resendService.sendEmail as jest.Mock).mock.calls[0][0];
      expect(sent.html).toContain('Acme &lt;Inc&gt;<br>1 Main St, Austin TX');
      expect(sent.text).toMatch(/^Hi\n\n--\nAcme <Inc>\n1 Main St, Austin TX\nUnsubscribe: https:\/\/app\.agentweb\.pro\//);
      const body = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(body.mailingAddressMissing).toBeUndefined();
      expect(body.emailId).toBeDefined();
      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', { emailDraft: null });
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('should return 400 if neither htmlContent nor textContent is provided', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };
      
      const mockLead = {
        leadId: 'lead1',
        listId: 'list1',
        email: 'lead@example.com',
      };
      
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Test Subject',
        // Missing both htmlContent and textContent
      };
      
      const handler = router.stack.find((r: any) => 
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }
      
      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('either htmlContent or textContent'),
        })
      );
    });

    it('ENG-266 Part 3: routes a mailbox (outlook) sender through its real provider instead of refusing it', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      const mockLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...mockLead, emailDraft: null });
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'ol-1', email: 'hunter@baldwin.com', fromName: 'Hunter', senderType: 'outlook', connectedAccountId: 'acct-1' }],
        }),
      });
      mockGetEmailProvider.mockReturnValue({
        sendEmail: jest.fn().mockResolvedValue({ messageId: 'ol-msg-1', threadId: '' }),
      });

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderId: 'ol-1',
        senderEmail: 'hunter@baldwin.com',
        senderName: 'Hunter',
        subject: 'Test Subject',
        htmlContent: '<p>Test content</p>',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      // Not routed through Resend at all — the whole point of ENG-266 Part 3.
      expect(resendService.sendEmail).not.toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalled();
    });

    it('returns 500 (not a silent success) when the resolved provider throws', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      const mockLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue(null); // Resend "failed"

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Test Subject',
        htmlContent: '<p>Test content</p>',
      };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId/send-email' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(500);
    });
  });

  describe('POST /api/crm/lists/:listId/leads/:leadId/reply-email', () => {
    beforeEach(() => {
      // ENG-3401: the sender's domain is the account's own.
      (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user-id', emailDomains: [{ domain: 'example.com' }] });
    });

    const findHandler = () =>
      router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId/reply-email' && r.route?.methods?.post
      );

    it('should return 400 if a required field is missing', async () => {
      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Re: Hi',
        // missing htmlContent and messageId
      };

      const handler = findHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 if the lead is not found', async () => {
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(null);

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Re: Hi',
        htmlContent: '<p>reply</p>',
        messageId: 'orig-msg-1',
      };

      const handler = findHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(404);
    });

    it('returns 500 (not a silent success) when the resolved provider throws', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      const mockLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue(null); // Resend "failed"

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Re: Hi',
        htmlContent: '<p>reply</p>',
        messageId: 'orig-msg-1',
      };

      const handler = findHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(500);
    });

    it('sends the reply via Resend with inReplyTo mapped from messageId (unconfigured/ad-hoc sender)', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      const mockLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'reply-id-1' });

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderEmail: 'sender@example.com',
        senderName: 'Sender Name',
        subject: 'Re: Hi',
        htmlContent: '<p>reply</p>',
        messageId: 'orig-msg-1',
      };

      const handler = findHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(resendService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'Sender Name <sender@example.com>',
          to: 'lead@example.com',
          subject: 'Re: Hi',
          html: '<p>reply</p>',
          inReplyTo: 'orig-msg-1',
        }),
      );
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ emailId: 'reply-id-1' }),
      );
    });

    it('ENG-266 Part 3: routes a mailbox (outlook) sender through its real provider instead of refusing it', async () => {
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id' };
      const mockLead = { leadId: 'lead1', listId: 'list1', email: 'lead@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(mockLead);
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({
          senders: [{ id: 'ol-1', email: 'hunter@baldwin.com', fromName: 'Hunter', senderType: 'outlook', connectedAccountId: 'acct-1' }],
        }),
      });
      mockGetEmailProvider.mockReturnValue({
        sendEmail: jest.fn().mockResolvedValue({ messageId: 'ol-msg-1', threadId: '' }),
      });

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = {
        senderId: 'ol-1',
        senderEmail: 'hunter@baldwin.com',
        senderName: 'Hunter',
        subject: 'Re: Hi',
        htmlContent: '<p>reply</p>',
        messageId: 'orig-msg-1',
      };

      const handler = findHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(resendService.sendEmail).not.toHaveBeenCalled();
      expect(mockResponse.status).not.toHaveBeenCalledWith(400);
      expect(mockResponse.status).not.toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalled();
    });
  });

  describe('PUT /api/crm/lists/:listId/auto-draft', () => {
    it('should update auto draft settings with instruction', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({
        ...mockList,
        autoDraftEnabled: true,
        autoDraftInstruction: 'Use an urgent but friendly tone.',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { enabled: true, instruction: 'Use an urgent but friendly tone.' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/auto-draft' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        autoDraftEnabled: true,
        autoDraftInstruction: 'Use an urgent but friendly tone.'
      });
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          autoDraftEnabled: true,
          autoDraftInstruction: 'Use an urgent but friendly tone.',
        })
      );
    });

    it('should return 400 when instruction is not a string', async () => {
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { enabled: true, instruction: 123 };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/auto-draft' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'instruction must be a string' });
    });

    it('should accept autoSendEnabled parameter', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({
        ...mockList,
        autoDraftEnabled: true,
        autoDraftInstruction: '',
        autoSendEnabled: true,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { enabled: true, autoSendEnabled: true };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/auto-draft' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', expect.objectContaining({
        autoDraftEnabled: true,
        autoSendEnabled: true,
      }));
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          autoDraftEnabled: true,
          autoSendEnabled: true,
        })
      );
    });

    it('should return 400 when autoSendEnabled is not a boolean', async () => {
      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { enabled: true, autoSendEnabled: 'yes' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/auto-draft' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'autoSendEnabled must be a boolean' });
    });
  });

  describe('POST /api/crm/sync-subscribers', () => {
    const { taskDb, subscriberDb } = require('../services/db');

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should sync subscribers to CRM lead list', async () => {
      const mockTask = {
        taskId: 'task1',
        name: 'Test Task',
        userId: 'test-user-id',
      };

      const mockSubscribers = [
        {
          email: 'subscriber1@example.com',
          firstName: 'John',
          lastName: 'Doe',
          unsubscribed: false,
          subscribedAt: '2024-01-01T00:00:00Z',
        },
        {
          email: 'subscriber2@example.com',
          unsubscribed: true,
          subscribedAt: '2024-01-02T00:00:00Z',
        },
      ];

      const mockLeadList = {
        listId: 'list1',
        name: 'Test Task Subscribers',
        userId: 'test-user-id',
      };

      const mockBatchResult = {
        successCount: 2,
        newCount: 2,
        mergedCount: 0,
        errorCount: 0,
        errors: [],
      };

      (taskDb.getTaskById as jest.Mock).mockResolvedValue(mockTask);
      (subscriberDb.getAllTaskSubscribers as jest.Mock).mockResolvedValue(mockSubscribers);
      (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([]);
      (crmDb.createLeadList as jest.Mock).mockResolvedValue(mockLeadList);
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue(mockBatchResult);

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(taskDb.getTaskById).toHaveBeenCalledWith('task1');
      expect(subscriberDb.getAllTaskSubscribers).toHaveBeenCalledWith('task1');
      expect(crmDb.createLeadList).toHaveBeenCalledWith(
        'test-user-id',
        'Test Task Subscribers',
        'Subscribers synced from task: Test Task'
      );
      expect(crmDb.batchCreateLeads).toHaveBeenCalled();
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          listId: 'list1',
          listName: 'Test Task Subscribers',
          successCount: 2,
        })
      );
    });

    it('should use existing lead list if it exists', async () => {
      const mockTask = {
        taskId: 'task1',
        name: 'Test Task',
        userId: 'test-user-id',
      };

      const mockSubscribers = [
        {
          email: 'subscriber1@example.com',
          unsubscribed: false,
          subscribedAt: '2024-01-01T00:00:00Z',
        },
      ];

      const mockExistingList = {
        listId: 'existing-list',
        name: 'Test Task Subscribers',
        userId: 'test-user-id',
      };

      const mockBatchResult = {
        successCount: 1,
        newCount: 0,
        mergedCount: 1,
        errorCount: 0,
        errors: [],
      };

      (taskDb.getTaskById as jest.Mock).mockResolvedValue(mockTask);
      (subscriberDb.getAllTaskSubscribers as jest.Mock).mockResolvedValue(mockSubscribers);
      (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([mockExistingList]);
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue(mockBatchResult);

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.createLeadList).not.toHaveBeenCalled();
      expect(crmDb.batchCreateLeads).toHaveBeenCalledWith('existing-list', expect.any(Array), { origin: 'integration' });
    });

    it('should return 400 if no subscribers to sync', async () => {
      const mockTask = {
        taskId: 'task1',
        name: 'Test Task',
        userId: 'test-user-id',
      };

      (taskDb.getTaskById as jest.Mock).mockResolvedValue(mockTask);
      (subscriberDb.getAllTaskSubscribers as jest.Mock).mockResolvedValue([]);

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'No subscribers to sync',
        })
      );
    });

    it('should return 403 if user does not own the task', async () => {
      const mockTask = {
        taskId: 'task1',
        name: 'Test Task',
        userId: 'other-user-id',
      };

      (taskDb.getTaskById as jest.Mock).mockResolvedValue(mockTask);

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(403);
    });

    it('should include subscribed field in customFields', async () => {
      const mockTask = {
        taskId: 'task1',
        name: 'Test Task',
        userId: 'test-user-id',
      };

      const mockSubscribers = [
        {
          email: 'subscriber1@example.com',
          unsubscribed: false,
          subscribedAt: '2024-01-01T00:00:00Z',
        },
        {
          email: 'subscriber2@example.com',
          unsubscribed: true,
          subscribedAt: '2024-01-02T00:00:00Z',
        },
      ];

      const mockLeadList = {
        listId: 'list1',
        name: 'Test Task Subscribers',
        userId: 'test-user-id',
      };

      (taskDb.getTaskById as jest.Mock).mockResolvedValue(mockTask);
      (subscriberDb.getAllTaskSubscribers as jest.Mock).mockResolvedValue(mockSubscribers);
      (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([]);
      (crmDb.createLeadList as jest.Mock).mockResolvedValue(mockLeadList);
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue({
        successCount: 2,
        newCount: 2,
        mergedCount: 0,
        errorCount: 0,
        errors: [],
      });

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) => 
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.batchCreateLeads).toHaveBeenCalled();
      const leadsPassed = (crmDb.batchCreateLeads as jest.Mock).mock.calls[0][1];
      expect(leadsPassed[0].customFields.subscribed).toBe('yes');
      expect(leadsPassed[1].customFields.subscribed).toBe('no');
    });
  });

  describe('POST /api/crm/lists/:listId/leads/export', () => {
    it('should export leads to CSV and return export entry', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
        fieldNames: ['email', 'firstName', 'customField1'],
        csvExportHistory: [],
      };

      const mockLeads = [
        { leadId: 'lead1', email: 'john@example.com', firstName: 'John', lastName: 'Doe', customFields: { customField1: 'value1' } },
        { leadId: 'lead2', email: 'jane@example.com', firstName: 'Jane', lastName: 'Smith', customFields: { customField1: 'value2' } },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({});
      mockUploadFileToS3.mockResolvedValue({
        success: true,
        url: 'https://s3.amazonaws.com/bucket/test-export.csv',
        key: 'test-export.csv',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.getLeadsByListId).toHaveBeenCalledWith('list1', 200, undefined);
      expect(mockUploadFileToS3).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.stringContaining('Test_List_export_'),
        'test-user-id',
        'text/csv'
      );
      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', {
        csvExportHistory: expect.arrayContaining([
          expect.objectContaining({
            recordCount: 2,
            fileUrl: 'https://s3.amazonaws.com/bucket/test-export.csv',
          }),
        ]),
      });
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          export: expect.objectContaining({
            recordCount: 2,
            fileUrl: 'https://s3.amazonaws.com/bucket/test-export.csv',
          }),
        })
      );
    });

    it('should return 400 if no leads to export', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: [],
        lastEvaluatedKey: null,
        hasMore: false,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'No leads to export' })
      );
    });

    it('should return 403 if user does not own the list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'other-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(403);
    });

    it('should return 404 if list not found', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(null);

      mockRequest.params = { listId: 'nonexistent' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(404);
    });

    it('should cap export history at 50 entries', async () => {
      const existingHistory = Array.from({ length: 50 }, (_, i) => ({
        exportId: `exp_old_${i}`,
        recordCount: 5,
        exportedAt: '2026-01-01T00:00:00.000Z',
        fileUrl: `https://s3.amazonaws.com/bucket/old_${i}.csv`,
        filename: `old_${i}.csv`,
      }));

      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
        csvExportHistory: existingHistory,
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: [{ leadId: 'lead1', email: 'test@example.com', firstName: 'Test' }],
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({});
      mockUploadFileToS3.mockResolvedValue({
        success: true,
        url: 'https://s3.amazonaws.com/bucket/new-export.csv',
        key: 'new-export.csv',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updateCall = (crmDb.updateLeadList as jest.Mock).mock.calls[0];
      const updatedHistory = updateCall[1].csvExportHistory;
      expect(updatedHistory).toHaveLength(50);
      expect(updatedHistory[0].fileUrl).toBe('https://s3.amazonaws.com/bucket/new-export.csv');
    });

    it('should return 500 if S3 upload fails', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({
        items: [{ leadId: 'lead1', email: 'test@example.com', firstName: 'Test' }],
        lastEvaluatedKey: null,
        hasMore: false,
      });
      mockUploadFileToS3.mockResolvedValue({
        success: false,
        error: 'Upload failed',
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = {};

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(500);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to upload CSV to storage' })
      );
    });

    // ENG-1388: card revenue is Enigma-licensed internal-use-only data. A CSV
    // export leaves the system as a downloadable file, so it must never carry
    // a card-revenue column/value for a requester who isn't Enigma-allowlisted
    // — found live: the export route's only gate was list-editor access, with
    // no allowlist awareness at all.
    describe('card revenue exclusion (ENG-1388)', () => {
      afterEach(() => {
        (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(false);
      });

      it('excludes card-revenue columns and values for a non-allowlisted requester', async () => {
        (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(false);
        const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id', fieldNames: [] };
        const mockLeads = [
          {
            leadId: 'lead1',
            email: 'john@example.com',
            customFields: { card_revenue_12m: '41999657', card_revenue_period_end: '2026-06-30', industry: 'Software' },
          },
        ];
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
        (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({ items: mockLeads, lastEvaluatedKey: null, hasMore: false });
        (crmDb.updateLeadList as jest.Mock).mockResolvedValue({});
        mockUploadFileToS3.mockResolvedValue({ success: true, url: 'https://s3.amazonaws.com/bucket/export.csv', key: 'export.csv' });

        mockRequest.params = { listId: 'list1' };
        mockRequest.body = {};
        const handler = router.stack.find((r: any) =>
          r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
        );
        if (handler && handler.route) {
          await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        }

        const csvBuffer: Buffer = mockUploadFileToS3.mock.calls[0][0];
        const csvContent = csvBuffer.toString('utf-8');
        expect(csvContent).not.toContain('card_revenue_12m');
        expect(csvContent).not.toContain('card_revenue_period_end');
        expect(csvContent).not.toContain('41999657');
        expect(csvContent).toContain('industry');
        expect(csvContent).toContain('Software');
      });

      it('includes card-revenue columns and values for an allowlisted requester', async () => {
        (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(true);
        const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id', fieldNames: [] };
        const mockLeads = [
          {
            leadId: 'lead1',
            email: 'john@example.com',
            customFields: { card_revenue_12m: '41999657', industry: 'Software' },
          },
        ];
        (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
        (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({ items: mockLeads, lastEvaluatedKey: null, hasMore: false });
        (crmDb.updateLeadList as jest.Mock).mockResolvedValue({});
        mockUploadFileToS3.mockResolvedValue({ success: true, url: 'https://s3.amazonaws.com/bucket/export.csv', key: 'export.csv' });

        mockRequest.params = { listId: 'list1' };
        mockRequest.body = {};
        const handler = router.stack.find((r: any) =>
          r.route?.path === '/lists/:listId/leads/export' && r.route?.methods?.post
        );
        if (handler && handler.route) {
          await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
        }

        const csvBuffer: Buffer = mockUploadFileToS3.mock.calls[0][0];
        const csvContent = csvBuffer.toString('utf-8');
        expect(csvContent).toContain('card_revenue_12m');
        expect(csvContent).toContain('41999657');
      });
    });
  });

  describe('GET /api/crm/lists/:listId/export-history', () => {
    it('should return export history for a list, for an Enigma-allowlisted requester', async () => {
      // ENG-1388 (CodeRabbit on #3108): a stored export's fileUrl carries
      // whatever the list had at export time, potentially including card
      // revenue, and history has no per-entry record of that — so a
      // non-allowlisted requester now gets fileUrl redacted (see the
      // dedicated describe block below). This test pins the unrestricted
      // case: an allowlisted requester still sees the real link.
      (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(true);
      const mockHistory = [
        {
          exportId: 'exp_1',
          recordCount: 10,
          exportedAt: '2026-02-18T00:00:00.000Z',
          fileUrl: 'https://s3.amazonaws.com/bucket/export.csv',
          filename: 'export.csv',
        },
      ];

      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
        csvExportHistory: mockHistory,
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/export-history' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith({ history: mockHistory });
      (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(false);
    });

    // ENG-1388: a past export's fileUrl is a public S3 link, and history
    // carries no record of whether that specific export included card
    // revenue — the export route only started excluding it going forward.
    // A non-allowlisted viewer must not be able to fetch an old export's
    // link through this endpoint just because they can read the list.
    it('redacts fileUrl on every history entry for a non-allowlisted requester', async () => {
      (isEnigmaEnrichmentEnabledForUser as jest.Mock).mockReturnValue(false);
      const mockHistory = [
        { exportId: 'exp_1', recordCount: 10, exportedAt: '2026-02-18T00:00:00.000Z', fileUrl: 'https://s3.amazonaws.com/bucket/export.csv', filename: 'export.csv' },
        { exportId: 'exp_2', recordCount: 5, exportedAt: '2026-02-10T00:00:00.000Z', fileUrl: 'https://s3.amazonaws.com/bucket/old.csv', filename: 'old.csv' },
      ];
      const mockList = { listId: 'list1', name: 'Test List', userId: 'test-user-id', csvExportHistory: mockHistory };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/export-history' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const responseArg = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(responseArg.history).toHaveLength(2);
      for (const entry of responseArg.history) {
        expect(entry.fileUrl).toBeNull();
        expect(entry.restricted).toBe(true);
      }
      // Non-sensitive fields survive so the UI can still list past exports.
      expect(responseArg.history[0].exportId).toBe('exp_1');
      expect(responseArg.history[0].recordCount).toBe(10);
    });

    it('should return empty array when no export history exists', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/export-history' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.json).toHaveBeenCalledWith({ history: [] });
    });

    it('should return 403 if user does not own the list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'other-user-id',
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/export-history' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(403);
    });

    it('should return 404 if list not found', async () => {
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(null);

      mockRequest.params = { listId: 'nonexistent' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/export-history' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(404);
    });
  });

  describe('PUT /api/crm/lists/:listId - statusConfig', () => {
    it('should update statusConfig for a lead list', async () => {
      const mockList = {
        listId: 'list1',
        name: 'Test List',
        userId: 'test-user-id',
      };

      const statusConfig = [
        { value: 'new', label: 'New', color: 'gray', type: 'active' },
        { value: 'won', label: 'Won', color: 'green', type: 'won' },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({ ...mockList, statusConfig });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { statusConfig };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', { statusConfig });
    });

    it('should return 400 if statusConfig is not an array', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { statusConfig: 'not-an-array' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'statusConfig must be an array' });
    });

    it('should return 400 if statusConfig entry missing required fields', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { statusConfig: [{ value: 'new', label: 'New' }] };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'Each statusConfig entry must have value, label, color, and type' });
    });

    it('should return 400 if statusConfig type is invalid', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { statusConfig: [{ value: 'x', label: 'X', color: 'gray', type: 'invalid' }] };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'statusConfig type must be one of: active, won, lost, churned' });
    });
  });

  describe('PUT /api/crm/lists/:listId - listType', () => {
    it('should set listType when not already set', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({ ...mockList, listType: 'customers' });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { listType: 'customers' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', { listType: 'customers' });
    });

    it('should return 400 if listType already set', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id', listType: 'sales' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { listType: 'customers' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'listType is already set and cannot be changed' });
    });

    it('should return 400 if listType is invalid', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { listType: 'invalid' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'listType must be "sales", "customers" or "session"' });
    });

    // ENG-2311: 'session' is a valid set-once type; the contract is the vocabulary + set-once.
    it('should accept "session" when listType is not yet set', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.updateLeadList as jest.Mock).mockResolvedValue({ ...mockList, listType: 'session' });

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { listType: 'session' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.updateLeadList).toHaveBeenCalledWith('list1', { listType: 'session' });
    });

    it.each(['session', 'sales', 'customers'])('set-once: refuses to change a list already typed "%s"', async (existing) => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id', listType: existing };
      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);

      mockRequest.params = { listId: 'list1' };
      mockRequest.body = { listType: existing === 'session' ? 'sales' : 'session' };

      const handler = router.stack.find((r: any) => r.route?.path === '/lists/:listId' && r.route?.methods?.put);
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith({ message: 'listType is already set and cannot be changed' });
      expect(crmDb.updateLeadList).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/crm/lists/:listId/leads/:leadId - status change', () => {
    it('should create status.changed engagement when status changes', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = { leadId: 'lead1', status: 'new', email: 'test@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...existingLead, status: 'qualified' });
      (crmDb.addLeadEngagement as jest.Mock).mockResolvedValue({});

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = { status: 'qualified' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.addLeadEngagement).toHaveBeenCalledWith('list1', 'lead1', expect.objectContaining({
        eventType: 'status.changed',
        eventData: expect.objectContaining({
          from: 'new',
          to: 'qualified',
        }),
      }));
      expect(crmDb.updateLead).toHaveBeenCalled();
    });

    it('should not create engagement when status is unchanged', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = { leadId: 'lead1', status: 'new', email: 'test@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = { status: 'new' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.addLeadEngagement).not.toHaveBeenCalled();
      expect(crmDb.updateLead).toHaveBeenCalled();
    });

    it('should update lead with dealValue and dealCurrency', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = { leadId: 'lead1', status: 'negotiating', email: 'test@example.com' };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue({ ...existingLead, status: 'won', dealValue: 10000, dealCurrency: 'USD' });
      (crmDb.addLeadEngagement as jest.Mock).mockResolvedValue({});

      mockRequest.params = { listId: 'list1', leadId: 'lead1' };
      mockRequest.body = { status: 'won', dealValue: 10000, dealCurrency: 'USD' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/:leadId' && r.route?.methods?.put
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.addLeadEngagement).toHaveBeenCalledWith('list1', 'lead1', expect.objectContaining({
        eventType: 'status.changed',
        eventData: expect.objectContaining({
          from: 'negotiating',
          to: 'won',
          dealValue: 10000,
          dealCurrency: 'USD',
        }),
      }));
      expect(crmDb.updateLead).toHaveBeenCalledWith('list1', 'lead1', expect.objectContaining({
        status: 'won',
        dealValue: 10000,
        dealCurrency: 'USD',
      }));
    });
  });

  describe('POST /api/crm/lists/:listId/leads/:leadId/fields/:field/reject', () => {
    const findRejectHandler = () => router.stack.find((r: any) =>
      r.route?.path === '/lists/:listId/leads/:leadId/fields/:field/reject' && r.route?.methods?.post
    );

    it('preserves a custom field value (does not null out customFields[field]) when marked wrong', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = {
        leadId: 'lead1',
        email: 'a@b.com',
        customFields: { funding_stage: 'Series B', industry: 'SaaS' },
        enrichmentMetadata: { funding_stage: { provider: 'enrich.so' } },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = { reason: 'outdated' };

      const handler = findRejectHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updateCall = (crmDb.updateLead as jest.Mock).mock.calls[0];
      expect(updateCall).toBeDefined();
      const updates = updateCall[2];
      expect(updates).not.toHaveProperty('customFields');
    });

    it('stamps enrichmentMetadata[field] with rejectedReason and rejectedAt while preserving prior metadata', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const priorMeta = { provider: 'enrich.so', enrichedAt: '2026-01-01T00:00:00.000Z', sourceQuote: 'q' };
      const existingLead = {
        leadId: 'lead1',
        email: 'a@b.com',
        customFields: { funding_stage: 'Series B' },
        enrichmentMetadata: { funding_stage: priorMeta, industry: { provider: 'web' } },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = { reason: 'outdated' };

      const handler = findRejectHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updates = (crmDb.updateLead as jest.Mock).mock.calls[0][2];
      expect(updates.enrichmentMetadata.funding_stage).toEqual(expect.objectContaining({
        ...priorMeta,
        rejectedReason: 'outdated',
        rejectedAt: expect.any(String),
      }));
      // prior metadata for other fields is preserved
      expect(updates.enrichmentMetadata.industry).toEqual({ provider: 'web' });
    });

    it("defaults rejectedReason to 'user-rejected' when no reason is provided", async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = {
        leadId: 'lead1',
        email: 'a@b.com',
        customFields: { funding_stage: 'Series B' },
        enrichmentMetadata: {},
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = {};

      const handler = findRejectHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updates = (crmDb.updateLead as jest.Mock).mock.calls[0][2];
      expect(updates.enrichmentMetadata.funding_stage.rejectedReason).toBe('user-rejected');
    });

    it('strips a prior verifiedBy stamp when re-marking the same field wrong', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const priorMeta = {
        provider: 'enrich.so',
        sourceUrl: 'https://x.example',
        verifiedBy: { userId: 'someone', at: '2026-01-01T00:00:00.000Z' },
      };
      const existingLead = {
        leadId: 'lead1',
        customFields: { funding_stage: 'Series B' },
        enrichmentMetadata: { funding_stage: priorMeta },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = { reason: 'changed-my-mind' };

      const handler = findRejectHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updated = (crmDb.updateLead as jest.Mock).mock.calls[0][2].enrichmentMetadata.funding_stage;
      expect(updated).not.toHaveProperty('verifiedBy');
      expect(updated.rejectedReason).toBe('changed-my-mind');
      expect(updated.provider).toBe('enrich.so');
      expect(updated.sourceUrl).toBe('https://x.example');
    });
  });

  describe('POST /api/crm/lists/:listId/leads/:leadId/fields/:field/verify', () => {
    const findVerifyHandler = () => router.stack.find((r: any) =>
      r.route?.path === '/lists/:listId/leads/:leadId/fields/:field/verify' && r.route?.methods?.post
    );

    it('stamps verifiedBy with userId and timestamp on a fresh field', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = {
        leadId: 'lead1',
        customFields: { funding_stage: 'Series B' },
        enrichmentMetadata: { funding_stage: { provider: 'enrich.so' } },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = {};

      const handler = findVerifyHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updated = (crmDb.updateLead as jest.Mock).mock.calls[0][2].enrichmentMetadata.funding_stage;
      expect(updated.verifiedBy).toEqual({ userId: 'test-user-id', at: expect.any(String) });
      expect(updated.provider).toBe('enrich.so');
    });

    it('strips prior rejectedReason and rejectedAt when verifying a previously-wrong field', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const priorMeta = {
        provider: 'enrich.so',
        sourceUrl: 'https://x.example',
        rejectedReason: 'marked-wrong',
        rejectedAt: '2026-01-01T00:00:00.000Z',
      };
      const existingLead = {
        leadId: 'lead1',
        customFields: { funding_stage: 'Series B' },
        enrichmentMetadata: { funding_stage: priorMeta },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = {};

      const handler = findVerifyHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updated = (crmDb.updateLead as jest.Mock).mock.calls[0][2].enrichmentMetadata.funding_stage;
      expect(updated).not.toHaveProperty('rejectedReason');
      expect(updated).not.toHaveProperty('rejectedAt');
      expect(updated.verifiedBy).toEqual({ userId: 'test-user-id', at: expect.any(String) });
      expect(updated.provider).toBe('enrich.so');
      expect(updated.sourceUrl).toBe('https://x.example');
    });

    it('does not affect metadata for other fields on the lead', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const existingLead = {
        leadId: 'lead1',
        customFields: {},
        enrichmentMetadata: {
          funding_stage: { provider: 'enrich.so' },
          industry:      { provider: 'web', rejectedAt: '2026-01-01T00:00:00.000Z' },
        },
      };

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadById as jest.Mock).mockResolvedValue(existingLead);
      (crmDb.updateLead as jest.Mock).mockResolvedValue(existingLead);

      mockRequest.params = { listId: 'list1', leadId: 'lead1', field: 'funding_stage' };
      mockRequest.body = {};

      const handler = findVerifyHandler();
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      const updatedMeta = (crmDb.updateLead as jest.Mock).mock.calls[0][2].enrichmentMetadata;
      // Other field's reject stamp must NOT be cleared by a verify on a sibling.
      expect(updatedMeta.industry).toEqual({ provider: 'web', rejectedAt: '2026-01-01T00:00:00.000Z' });
    });
  });

  describe('GET /api/crm/lists/:listId/leads - status filtering', () => {
    it('should use status GSI when status filter is provided alone', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id' };
      const mockLeads = [
        { leadId: 'lead1', email: 'a@test.com', status: 'qualified' },
        { leadId: 'lead2', email: 'b@test.com', status: 'qualified' },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByStatus as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 0, last7Days: 0, totalAllMessages: 0,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50', status: 'qualified' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      expect(crmDb.getLeadsByStatus).toHaveBeenCalledWith('list1', 'qualified', expect.any(Number), undefined);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          leads: expect.arrayContaining([
            expect.objectContaining({ leadId: 'lead1' }),
            expect.objectContaining({ leadId: 'lead2' }),
          ]),
          totalFilteredCount: 2,
        })
      );
    });

    it('should filter by status in-memory when combined with ICP filter', async () => {
      const mockList = { listId: 'list1', name: 'Test', userId: 'test-user-id', icpsOnly: true };
      const mockLeads = [
        { leadId: 'lead1', email: 'a@test.com', status: 'qualified', isICP: 1 },
        { leadId: 'lead2', email: 'b@test.com', status: 'new', isICP: 1 },
      ];

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue(mockList);
      (crmDb.getLeadsByICPFlag as jest.Mock).mockResolvedValue({
        items: mockLeads,
        lastEvaluatedKey: null,
        hasMore: false,
      });
      (crmDb.getLeadEngagementCount as jest.Mock).mockResolvedValue({
        total: 0, last7Days: 0, totalAllMessages: 0,
      });

      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { page: '1', limit: '50', status: 'qualified' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads' && r.route?.methods?.get
      );
      if (handler && handler.route) {
        await handler.route.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      }

      // Should use ICP index, not status index
      expect(crmDb.getLeadsByICPFlag).toHaveBeenCalled();
      expect(crmDb.getLeadsByStatus).not.toHaveBeenCalled();

      const responsePayload = (mockResponse.json as jest.Mock).mock.calls[0][0];
      expect(responsePayload.leads).toHaveLength(1);
      expect(responsePayload.leads[0].leadId).toBe('lead1');
      expect(responsePayload.totalFilteredCount).toBe(1);
    });
  });

  // ENG-1002: the structured `anonymizedSkipped` field is only half the
  // report. Every one of these endpoints also hands back a human-readable
  // `message`, and that is what the portal actually shows — so a message that
  // stops at "Imported 0" reproduces the original defect (a response that
  // under-states what happened to the rows the user submitted) one layer out.
  describe('anonymizedSkipped in human-readable import summaries', () => {
    const { taskDb, subscriberDb } = require('../services/db');

    const runSyncSubscribers = async (batchResult: any) => {
      (taskDb.getTaskById as jest.Mock).mockResolvedValue({
        taskId: 'task1',
        name: 'Test Task',
        userId: 'test-user-id',
      });
      (subscriberDb.getAllTaskSubscribers as jest.Mock).mockResolvedValue([
        { email: 'subscriber1@example.com', unsubscribed: false, subscribedAt: '2024-01-01T00:00:00Z' },
      ]);
      (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([
        { listId: 'list1', name: 'Test Task Subscribers', userId: 'test-user-id' },
      ]);
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue(batchResult);

      mockRequest.method = 'POST';
      mockRequest.url = '/sync-subscribers';
      mockRequest.body = { taskId: 'task1' };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/sync-subscribers' && r.route?.methods?.post
      );
      expect(handler?.route).toBeDefined();
      await handler!.route!.stack[0].handle(mockRequest as Request, mockResponse as Response, mockNext);
      return (mockResponse.json as jest.Mock).mock.calls[0][0];
    };

    it('names the skipped placeholders in the subscriber-sync message', async () => {
      const payload = await runSyncSubscribers({
        successCount: 1,
        newCount: 1,
        mergedCount: 0,
        errorCount: 0,
        anonymizedSkipped: 2,
        errors: [],
      });

      expect(payload.anonymizedSkipped).toBe(2);
      expect(payload.message).toContain('2 anonymized LinkedIn placeholder(s) skipped');
    });

    it('leaves the subscriber-sync message untouched when nothing was skipped', async () => {
      const payload = await runSyncSubscribers({
        successCount: 1,
        newCount: 1,
        mergedCount: 0,
        errorCount: 0,
        anonymizedSkipped: 0,
        errors: [],
      });

      expect(payload.anonymizedSkipped).toBe(0);
      expect(payload.message).not.toContain('placeholder');
    });

    const runLinkedInImport = async (batchResult: any) => {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      // LinkedIn's export puts a three-line notice above the real header, which
      // is why the route parses `from_line: 4`.
      zip.addFile(
        'Connections.csv',
        Buffer.from(
          'Notes:\n"When exporting your connection data..."\n\n' +
            'First Name,Last Name,URL,Email Address,Company,Position,Connected On\n' +
            'Ada,Lovelace,https://www.linkedin.com/in/ada,,Analytical Engines,Engineer,01 Jan 2024\n'
        )
      );

      (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list1', userId: 'test-user-id' });
      (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({ items: [], lastEvaluatedKey: undefined });
      (crmDb.batchCreateLeads as jest.Mock).mockResolvedValue(batchResult);

      mockRequest.method = 'POST';
      mockRequest.url = '/lists/list1/leads/import-linkedin';
      mockRequest.params = { listId: 'list1' };
      mockRequest.query = { mode: 'import' };
      mockRequest.body = { userLinkedInUrl: 'https://www.linkedin.com/in/test-user' };
      (mockRequest as any).file = { buffer: zip.toBuffer() };

      const handler = router.stack.find((r: any) =>
        r.route?.path === '/lists/:listId/leads/import-linkedin' && r.route?.methods?.post
      );
      expect(handler?.route).toBeDefined();
      // stack[0] is multer's upload.single('file'); the request already carries
      // a parsed `file`, so drive the route handler itself.
      await handler!.route!.stack[1].handle(mockRequest as Request, mockResponse as Response, mockNext);
      return (mockResponse.json as jest.Mock).mock.calls[0][0];
    };

    it('names the skipped placeholders in the LinkedIn-connections import message', async () => {
      const payload = await runLinkedInImport({
        successCount: 0,
        errorCount: 0,
        anonymizedSkipped: 1,
        errors: [],
      });

      expect(payload.anonymizedSkipped).toBe(1);
      expect(payload.message).toContain('1 anonymized LinkedIn placeholder(s) skipped');
    });

    it('leaves the LinkedIn-connections import message untouched when nothing was skipped', async () => {
      const payload = await runLinkedInImport({
        successCount: 0,
        errorCount: 0,
        anonymizedSkipped: 0,
        errors: [],
      });

      expect(payload.anonymizedSkipped).toBe(0);
      expect(payload.message).not.toContain('placeholder');
    });
  });
});

describe('GET/PUT /api/crm/mailing-address (CAN-SPAM)', () => {
  const layer = (method: 'get' | 'put') => {
    const r: any = (router as any).stack.find((l: any) => l.route?.path === '/mailing-address' && l.route?.methods?.[method]);
    return r.route.stack[r.route.stack.length - 1].handle; // after the rate limiter on PUT
  };
  const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
  const users: Record<string, any> = {};
  let realGetMailingAddress: any;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(users, { solo: { userId: 'solo' }, owner: { userId: 'owner', orgId: 'org1', orgRole: 'owner' }, member: { userId: 'member', orgId: 'org1', orgRole: 'member' } });
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => users[id]);
    (userDb as any).getUserByIdConsistent = jest.fn(async (id: string) => users[id]);
    (orgDb.getOrgById as jest.Mock).mockResolvedValue({ orgId: 'org1', ownerUserId: 'owner' });
    (settingsService as any).deleteSetting = jest.fn();
    (settingsService.setSetting as jest.Mock).mockResolvedValue(undefined);
    realGetMailingAddress = jest.requireActual('../services/mailingAddress').getMailingAddress;
    const mocked = jest.requireMock('../services/mailingAddress');
    (mocked.getMailingAddress as jest.Mock).mockImplementation(realGetMailingAddress);
    (settingsService.getSetting as jest.Mock).mockImplementation(async (name: string) =>
      name === 'outreach_mailing_address:org:org1' ? { settingValue: JSON.stringify({ address: 'Org HQ, Austin TX', updatedAt: 'x', updatedBy: 'owner' }) } : null);
  });
  afterEach(() => { (jest.requireMock('../services/mailingAddress').getMailingAddress as jest.Mock).mockImplementation(async () => mockMailingAddress.value); });

  it('GET: the address of the org, its scope, and whether this caller may change it', async () => {
    const r1 = res();
    await layer('get')({ user: { userId: 'member' } } as any, r1);
    expect(r1.json).toHaveBeenCalledWith({ address: 'Org HQ, Austin TX', scope: 'org', canEdit: false, readOnlyReason: expect.stringMatching(/Only an owner or admin/) });
    const r2 = res();
    await layer('get')({ user: { userId: 'owner' } } as any, r2);
    expect(r2.json).toHaveBeenCalledWith({ address: 'Org HQ, Austin TX', scope: 'org', canEdit: true });
  });

  it('GET in a delegate session on a solo account: read-only, with the one-line reason', async () => {
    const r = res();
    await layer('get')({ user: { userId: 'solo' }, delegateInfo: { isDelegated: true } } as any, r);
    expect(r.json).toHaveBeenCalledWith({ address: null, scope: 'user', canEdit: false, readOnlyReason: expect.stringMatching(/signed in to AgentWeb themselves/) });
  });

  it('GET in a shared session: 403 restricted; unreadable: 503', async () => {
    const r1 = res();
    await layer('get')({ user: { userId: 'owner' }, restrictionProfile: 'share_link' } as any, r1);
    expect(r1.status).toHaveBeenCalledWith(403);
    (settingsService.getSetting as jest.Mock).mockRejectedValue(new Error('down'));
    const r2 = res();
    await layer('get')({ user: { userId: 'owner' } } as any, r2);
    expect(r2.status).toHaveBeenCalledWith(503);
  });

  it('PUT by a solo user: normalized, saved in their own row', async () => {
    const r = res();
    await layer('put')({ user: { userId: 'solo' }, body: { address: '  Solo  LLC \r\n\r\n 1 Main St ' } } as any, r);
    expect(r.json).toHaveBeenCalledWith({ address: 'Solo LLC\n1 Main St', scope: 'user', canEdit: true });
    expect(settingsService.setSetting).toHaveBeenCalledWith('outreach_mailing_address:user:solo', expect.stringContaining('"address":"Solo LLC\\n1 Main St"'), expect.any(String), 'solo');
  });

  it('PUT { address: null } by an org owner clears the org row', async () => {
    const r = res();
    await layer('put')({ user: { userId: 'owner' }, body: { address: null } } as any, r);
    expect((settingsService as any).deleteSetting).toHaveBeenCalledWith('outreach_mailing_address:org:org1');
    expect(r.json).toHaveBeenCalledWith({ address: null, scope: 'org', canEdit: true });
  });

  it.each([
    ['an org member', { user: { userId: 'member' } }],
    ['a delegate session', { user: { userId: 'owner' }, delegateInfo: { isDelegated: true } }],
    ['an agent (self-call: MCP, API key, Emma)', { user: { userId: 'owner' }, isSelfCall: true }],
    ['an outside agent', { user: { userId: 'owner' }, isOutsideAgentCall: true }],
    ['a share-link visitor', { user: { userId: 'owner' }, restrictionProfile: 'share_link' }],
  ])('PUT by %s: 403, nothing written', async (_n, req) => {
    const r = res();
    await layer('put')({ ...req, body: { address: '1 Main St' } } as any, r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(settingsService.setSetting).not.toHaveBeenCalled();
  });

  const staff = { isDelegated: true, viaStaffPortal: true, isContractor: false, adminUserId: 'staff-1', adminEmail: 'staff@agentweb.example' };

  it('PUT by staff in the admin delegate session (solo account): saved in the customer\'s row, updatedBy names the staff member', async () => {
    const r = res();
    await layer('put')({ user: { userId: 'solo' }, delegateInfo: staff, body: { address: 'Solo LLC, 1 Main St' } } as any, r);
    expect(r.json).toHaveBeenCalledWith({ address: 'Solo LLC, 1 Main St', scope: 'user', canEdit: true });
    expect(settingsService.setSetting).toHaveBeenCalledWith('outreach_mailing_address:user:solo',
      expect.stringContaining('"updatedBy":"staff:staff@agentweb.example (staff-1) for solo"'), expect.any(String), 'staff:staff@agentweb.example (staff-1) for solo');
  });

  it('PUT by staff acting as an org owner: saved in the org row; GET shows it editable', async () => {
    const r = res();
    await layer('put')({ user: { userId: 'owner' }, delegateInfo: staff, body: { address: 'Org HQ, Austin TX' } } as any, r);
    expect(r.json).toHaveBeenCalledWith({ address: 'Org HQ, Austin TX', scope: 'org', canEdit: true });
    expect(settingsService.setSetting).toHaveBeenCalledWith('outreach_mailing_address:org:org1', expect.any(String), expect.any(String), 'staff:staff@agentweb.example (staff-1) for owner');
    const g = res();
    await layer('get')({ user: { userId: 'owner' }, delegateInfo: staff } as any, g);
    expect(g.json).toHaveBeenCalledWith({ address: 'Org HQ, Austin TX', scope: 'org', canEdit: true });
  });

  it.each([
    ['staff acting as an org member', { user: { userId: 'member' }, delegateInfo: staff }],
    ['a contractor delegate', { user: { userId: 'solo' }, delegateInfo: { ...staff, isContractor: true } }],
    ['a delegate token without the staff-portal marker (agent client_id, old token)', { user: { userId: 'solo' }, delegateInfo: { ...staff, viaStaffPortal: false } }],
    ['a staff delegate token used by a self-call', { user: { userId: 'solo' }, delegateInfo: staff, isSelfCall: true }],
  ])('PUT by %s: 403, nothing written', async (_n, req) => {
    const r = res();
    await layer('put')({ ...req, body: { address: '1 Main St' } } as any, r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(settingsService.setSetting).not.toHaveBeenCalled();
  });

  it('PUT with no address field or an invalid one: 400, nothing written; a failed write: 503', async () => {
    const r1 = res();
    await layer('put')({ user: { userId: 'solo' }, body: {} } as any, r1);
    expect(r1.status).toHaveBeenCalledWith(400);
    const r2 = res();
    await layer('put')({ user: { userId: 'solo' }, body: { address: '   ' } } as any, r2);
    expect(r2.status).toHaveBeenCalledWith(400);
    expect(settingsService.setSetting).not.toHaveBeenCalled();
    (settingsService.setSetting as jest.Mock).mockRejectedValue(new Error('down'));
    const r3 = res();
    await layer('put')({ user: { userId: 'solo' }, body: { address: '1 Main St' } } as any, r3);
    expect(r3.status).toHaveBeenCalledWith(503);
  });

  it('PUT is rate limited (the limiter sits before the handler)', () => {
    const r: any = (router as any).stack.find((l: any) => l.route?.path === '/mailing-address' && l.route?.methods?.put);
    expect(r.route.stack.length).toBe(2);
  });
});
