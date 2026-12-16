/**
 * Unit tests for HubspotAdapter.pushLeads — email validation.
 *
 * Regression coverage for the bug where a lead whose `email` field holds a URL
 * (e.g. "https://superdm.me/chessbaseindia") was pushed to HubSpot verbatim,
 * causing HubSpot to reject the upsert with INVALID_EMAIL and surface a
 * confusing per-lead error in the Sync Result.
 */

// Mock crmDb so persistence calls are no-ops
jest.mock('../services/db', () => ({
  crmDb: {
    updateLead: jest.fn().mockResolvedValue(undefined),
    getLeadListById: jest.fn().mockResolvedValue({ listId: 'list_1', name: 'Q1 Outbound' }),
  },
}));

// Mock HubSpotService — fromToken returns a stub service we can assert on
const mockUpsertContact = jest.fn();
const mockCreateContact = jest.fn();
const mockUpdateContact = jest.fn();
const mockEnsureContactProperty = jest.fn().mockResolvedValue('prop');
const mockEnsureDealProperty = jest.fn().mockResolvedValue('prop');
const mockResolveContactPropertyName = jest.fn().mockResolvedValue(null);
const mockCreateDeal = jest.fn();
const mockUpdateDeal = jest.fn();
const mockAssociateContactToDeal = jest.fn();
const mockSvc = {
  upsertContact: mockUpsertContact,
  createContact: mockCreateContact,
  updateContact: mockUpdateContact,
  ensureContactProperty: mockEnsureContactProperty,
  ensureDealProperty: mockEnsureDealProperty,
  resolveContactPropertyName: mockResolveContactPropertyName,
  createDeal: mockCreateDeal,
  updateDeal: mockUpdateDeal,
  associateContactToDeal: mockAssociateContactToDeal,
};
jest.mock('../services/hubspotService', () => ({
  HubSpotService: {
    fromToken: jest.fn(() => mockSvc),
    create: jest.fn(() => Promise.resolve(mockSvc)),
  },
}));

import { HubspotAdapter } from '../services/adapters/hubspotAdapter';
import { ExternalCrmSyncConfig, FieldMapping } from '../services/externalCrmSyncService';
import { CrmAuth } from '../services/adapters/crmAdapterTypes';
import { crmDb } from '../services/db';

const auth: CrmAuth = { type: 'token', apiKey: 'pat-test' };

const contactMapping: FieldMapping[] = [
  { agentwebField: 'email', crmProperty: 'email', direction: 'both', enabled: true },
  { agentwebField: 'firstName', crmProperty: 'firstname', direction: 'both', enabled: true },
];

function makeConfig(): ExternalCrmSyncConfig {
  return {
    provider: 'hubspot',
    listId: 'list_1',
    userId: 'user_1',
    apiKeyEncrypted: 'enc',
    autoSyncEnabled: false,
    contactFieldMapping: contactMapping,
    dealFieldMapping: [],
    customFieldMapping: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

// Batch push is ON by default now; these suites exercise the per-lead path, so
// pin the kill switch off for the whole file.
beforeAll(() => { process.env.HUBSPOT_BATCH_PUSH_ENABLED = 'false'; });
afterAll(() => { delete process.env.HUBSPOT_BATCH_PUSH_ENABLED; });

describe('HubspotAdapter.pushLeads — email validation', () => {
  let adapter: HubspotAdapter;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUpsertContact.mockResolvedValue({ contactId: 'c1', isNew: true });
    mockCreateContact.mockResolvedValue({ contactId: 'c1' });
    mockUpdateContact.mockResolvedValue({ contactId: 'c1' });
    mockCreateDeal.mockResolvedValue('deal_new');
    mockUpdateDeal.mockResolvedValue(undefined);
    mockAssociateContactToDeal.mockResolvedValue(undefined);
    adapter = new HubspotAdapter();
  });

  it('skips a lead whose email is a URL and records a clear error (no upsert attempted)', async () => {
    const leads = [
      { leadId: 'l1', listId: 'list_1', email: 'https://superdm.me/chessbaseindia', firstName: 'Chess' },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(1);
    expect(result.successCount).toBe(0);
    expect(result.newCount).toBe(0);
    expect(result.errors[0]).toContain('https://superdm.me/chessbaseindia');
    expect(result.errors[0]).toMatch(/invalid email/i);
  });

  it('skips a lead with a malformed email (no domain) without calling HubSpot', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'notanemail', firstName: 'Foo' }];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(1);
    expect(result.errors[0]).toMatch(/invalid email/i);
  });

  it('creates a contact (no upsert) for a lead with no email and no prior HubSpot id', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', firstName: 'Foo' }];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    // Cannot upsert (no email to dedup on) — must create directly.
    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).toHaveBeenCalledTimes(1);
    expect(mockCreateContact).toHaveBeenCalledWith(
      expect.objectContaining({ firstName: 'Foo' })
    );
    expect(result.successCount).toBe(1);
    expect(result.newCount).toBe(1);
    expect(result.errorCount).toBe(0);
  });

  it('creates a contact for a lead whose email is only whitespace (treated as missing)', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', email: '   ', firstName: 'Foo' }];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).toHaveBeenCalledTimes(1);
    expect(result.successCount).toBe(1);
    expect(result.newCount).toBe(1);
    expect(result.errorCount).toBe(0);
  });

  it('updates by stored hubspot_contact_id for an email-less lead synced before', async () => {
    const leads = [
      { leadId: 'l1', listId: 'list_1', firstName: 'Foo', syncMetadata: { hubspot_contact_id: 'c99' } },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(mockUpdateContact).toHaveBeenCalledTimes(1);
    expect(mockUpdateContact).toHaveBeenCalledWith(
      'c99',
      expect.objectContaining({ firstName: 'Foo' })
    );
    expect(result.successCount).toBe(1);
    expect(result.updatedCount).toBe(1);
    expect(result.newCount).toBe(0);
    expect(result.errorCount).toBe(0);
  });

  // ENG-2082: a lead first synced WITHOUT an email got contact A by id. When it later
  // gained an address the branch was chosen by email alone, so upsertContact matched on
  // the address, created contact B, and overwrote our stored id — orphaning A in the
  // customer's HubSpot as a duplicate nobody updates again.
  it('updates the stored contact id even once the lead HAS an email', async () => {
    const leads = [
      {
        leadId: 'l1', listId: 'list_1', firstName: 'Foo', email: 'foo@example.com',
        syncMetadata: { hubspot_contact_id: 'c99' },
      },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(mockUpdateContact).toHaveBeenCalledWith('c99', expect.objectContaining({ email: 'foo@example.com' }));
    expect(result.updatedCount).toBe(1);
    expect(result.newCount).toBe(0);
  });

  // Preferring the stored id must not cost us recovery: upsert used to recreate a contact
  // that had been deleted in HubSpot, and it still has to.
  it('falls back to upsert when the stored contact id no longer resolves', async () => {
    mockUpdateContact.mockRejectedValueOnce(Object.assign(new Error('not found'), { response: { status: 404 } }));
    const leads = [
      {
        leadId: 'l1', listId: 'list_1', firstName: 'Foo', email: 'foo@example.com',
        syncMetadata: { hubspot_contact_id: 'gone' },
      },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpdateContact).toHaveBeenCalledWith('gone', expect.anything());
    expect(mockUpsertContact).toHaveBeenCalledTimes(1);
    expect(result.errorCount).toBe(0);
    expect(result.successCount).toBe(1);
  });

  it('falls back to create when the stored id is stale and there is no email', async () => {
    mockUpdateContact.mockRejectedValueOnce(Object.assign(new Error('gone'), { response: { status: 410 } }));
    const leads = [
      { leadId: 'l1', listId: 'list_1', firstName: 'Foo', syncMetadata: { hubspot_contact_id: 'gone' } },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockCreateContact).toHaveBeenCalledTimes(1);
    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(0);
  });

  // The fallback is for a contact that is GONE. Treating every failure as gone turns a
  // rate limit into "create a new contact" — forking the record this branch exists to keep
  // whole. hubspotService retries a 429 once and then throws, so a sustained limit lands
  // here.
  it('does NOT fall back on a 429 — it reports the error instead of forking the contact', async () => {
    mockUpdateContact.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { response: { status: 429 } }));
    const leads = [
      {
        leadId: 'l1', listId: 'list_1', firstName: 'Foo', email: 'foo@example.com',
        syncMetadata: { hubspot_contact_id: 'c99' },
      },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(1);
    expect(result.newCount).toBe(0);
  });

  it('stamps sync_failed when the stored-contact update fails for a non-404 reason', async () => {
    mockUpdateContact.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { response: { status: 429 } }));
    const leads = [
      { leadId: 'l1', listId: 'list_1', firstName: 'Foo', email: 'foo@example.com',
        syncMetadata: { hubspot_contact_id: 'c99' } },
    ];

    await adapter.pushLeads(auth, leads, makeConfig());

    // Without this the lead keeps reading `synced` in the CRM after a sustained 429 and
    // never shows under the sync-failed filter — a silent sync outage.
    const stamped = (crmDb.updateLead as jest.Mock).mock.calls
      .map((c: any[]) => c[2])
      .find((u: any) => u?.syncMetadata?.syncStatus === 'sync_failed');
    expect(stamped).toBeDefined();
  });

  it('does NOT fall back on a 500 either', async () => {
    mockUpdateContact.mockRejectedValueOnce(Object.assign(new Error('boom'), { response: { status: 500 } }));
    const leads = [
      { leadId: 'l1', listId: 'list_1', firstName: 'Foo', syncMetadata: { hubspot_contact_id: 'c99' } },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(1);
  });

  it('skips an email-less lead that has no mappable properties (nothing to push)', async () => {
    // Only an email mapping is configured, and the lead has no email → no props.
    const leads = [{ leadId: 'l1', listId: 'list_1' }];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).not.toHaveBeenCalled();
    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(mockUpdateContact).not.toHaveBeenCalled();
    expect(result.successCount).toBe(0);
    expect(result.errorCount).toBe(0);
  });

  it('still pushes a lead with a valid email', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com', firstName: 'Real' }];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).toHaveBeenCalledTimes(1);
    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'real@example.com' })
    );
    expect(result.successCount).toBe(1);
    expect(result.newCount).toBe(1);
    expect(result.errorCount).toBe(0);
  });

  it('processes a mixed batch: valid leads sync, invalid-email leads are skipped with errors', async () => {
    const leads = [
      { leadId: 'l1', listId: 'list_1', email: 'good@example.com', firstName: 'A' },
      { leadId: 'l2', listId: 'list_1', email: 'https://superdm.me/chessbaseindia', firstName: 'B' },
      { leadId: 'l3', listId: 'list_1', email: 'also.good@example.org', firstName: 'C' },
    ];

    const result = await adapter.pushLeads(auth, leads, makeConfig());

    expect(mockUpsertContact).toHaveBeenCalledTimes(2);
    expect(result.successCount).toBe(2);
    expect(result.errorCount).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('https://superdm.me/chessbaseindia');
  });
});

describe('HubspotAdapter.pushLeads — lead list name/id enrichment', () => {
  let adapter: HubspotAdapter;

  const listMapping: FieldMapping[] = [
    { agentwebField: 'email', crmProperty: 'email', direction: 'both', enabled: true },
    { agentwebField: 'listName', crmProperty: 'lead_list_name', direction: 'push', enabled: true },
    { agentwebField: 'listId', crmProperty: 'lead_list_id', direction: 'push', enabled: true },
  ];

  function makeListConfig(overrides: Partial<ExternalCrmSyncConfig> = {}): ExternalCrmSyncConfig {
    return {
      provider: 'hubspot',
      listId: 'list_1',
      userId: 'user_1',
      apiKeyEncrypted: 'enc',
      autoSyncEnabled: false,
      contactFieldMapping: [{ agentwebField: 'email', crmProperty: 'email', direction: 'both', enabled: true }],
      dealFieldMapping: [],
      customFieldMapping: listMapping.filter(m => m.agentwebField !== 'email'),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockUpsertContact.mockResolvedValue({ contactId: 'c1', isNew: true });
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list_1', name: 'Q1 Outbound' });
    adapter = new HubspotAdapter();
  });

  it('pushes the resolved list name and list id as custom contact properties', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    const result = await adapter.pushLeads(auth, leads, makeListConfig());

    expect(crmDb.getLeadListById).toHaveBeenCalledWith('list_1');
    // ensureContactProperty runs for the non-standard list properties
    expect(mockEnsureContactProperty).toHaveBeenCalledWith('lead_list_name', expect.any(String));
    expect(mockEnsureContactProperty).toHaveBeenCalledWith('lead_list_id', expect.any(String));
    // The resolved list name + id reach HubSpot via customFields
    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        customFields: expect.objectContaining({
          lead_list_name: 'Q1 Outbound',
          lead_list_id: 'list_1',
        }),
      })
    );
    expect(result.successCount).toBe(1);
    expect(result.errorCount).toBe(0);
  });

  it('falls back to config.listName when the list lookup returns no name', async () => {
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue(null);
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    await adapter.pushLeads(auth, leads, makeListConfig({ listName: 'Fallback List' }));

    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        customFields: expect.objectContaining({
          lead_list_name: 'Fallback List',
          lead_list_id: 'list_1',
        }),
      })
    );
  });

  it('does not abort the push when the list lookup throws — list id still syncs', async () => {
    (crmDb.getLeadListById as jest.Mock).mockRejectedValue(new Error('dynamo down'));
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    const result = await adapter.pushLeads(auth, leads, makeListConfig());

    expect(result.successCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        customFields: expect.objectContaining({ lead_list_id: 'list_1' }),
      })
    );
  });

  it('omits list properties whose mappings are disabled', async () => {
    const config = makeListConfig({
      customFieldMapping: [
        { agentwebField: 'listName', crmProperty: 'lead_list_name', direction: 'push', enabled: false },
        { agentwebField: 'listId', crmProperty: 'lead_list_id', direction: 'push', enabled: false },
      ],
    });
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    await adapter.pushLeads(auth, leads, config);

    const call = mockUpsertContact.mock.calls[0][0];
    expect(call.customFields?.lead_list_name).toBeUndefined();
    expect(call.customFields?.lead_list_id).toBeUndefined();
  });

  it('prefers a list name already present on the lead over the looked-up name', async () => {
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com', listName: 'Lead-level Name' }];

    await adapter.pushLeads(auth, leads, makeListConfig());

    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        customFields: expect.objectContaining({ lead_list_name: 'Lead-level Name' }),
      })
    );
  });

  it('injects listName/listId for a legacy config that lacks them (no manual re-save needed)', async () => {
    // A config saved before this feature: customFieldMapping has only 'notes'.
    const legacy = makeListConfig({
      customFieldMapping: [{ agentwebField: 'notes', crmProperty: 'notes', direction: 'both', enabled: true }],
    });
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    await adapter.pushLeads(auth, leads, legacy);

    // Properties are still pre-created and the values still reach HubSpot.
    expect(mockEnsureContactProperty).toHaveBeenCalledWith('lead_list_name', expect.any(String));
    expect(mockEnsureContactProperty).toHaveBeenCalledWith('lead_list_id', expect.any(String));
    expect(mockUpsertContact).toHaveBeenCalledWith(
      expect.objectContaining({
        customFields: expect.objectContaining({
          lead_list_name: 'Q1 Outbound',
          lead_list_id: 'list_1',
        }),
      })
    );
  });

  it('respects an explicit listName mapping override instead of injecting the default', async () => {
    // User re-mapped listName to a different HubSpot property in the dialog.
    const config = makeListConfig({
      customFieldMapping: [
        { agentwebField: 'listName', crmProperty: 'custom_segment', direction: 'push', enabled: true },
      ],
    });
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    await adapter.pushLeads(auth, leads, config);

    const call = mockUpsertContact.mock.calls[0][0];
    // Honors the user's property name, not the default lead_list_name…
    expect(call.customFields?.custom_segment).toBe('Q1 Outbound');
    expect(call.customFields?.lead_list_name).toBeUndefined();
    // …but listId (not explicitly configured) is still injected with the default.
    expect(call.customFields?.lead_list_id).toBe('list_1');
  });

  it('does not re-enable a listName mapping the user explicitly disabled', async () => {
    // User unchecked listName in the dialog → an explicit disabled entry is stored.
    const config = makeListConfig({
      customFieldMapping: [
        { agentwebField: 'listName', crmProperty: 'lead_list_name', direction: 'push', enabled: false },
      ],
    });
    const leads = [{ leadId: 'l1', listId: 'list_1', email: 'real@example.com' }];

    await adapter.pushLeads(auth, leads, config);

    const call = mockUpsertContact.mock.calls[0][0];
    expect(call.customFields?.lead_list_name).toBeUndefined();
    // listId has no explicit entry, so it is still injected.
    expect(call.customFields?.lead_list_id).toBe('list_1');
  });
});

describe('HubspotAdapter.pushLeads — pipeline migration on deal update', () => {
  let adapter: HubspotAdapter;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUpsertContact.mockResolvedValue({ contactId: 'c1', isNew: false });
    mockCreateDeal.mockResolvedValue('deal_new');
    mockUpdateDeal.mockResolvedValue(undefined);
    mockAssociateContactToDeal.mockResolvedValue(undefined);
    adapter = new HubspotAdapter();
  });

  it('sends the configured pipeline when UPDATING an existing deal (so it migrates)', async () => {
    const config: ExternalCrmSyncConfig = {
      ...makeConfig(),
      externalPipelineId: 'pipe_new',
      dealFieldMapping: [
        { agentwebField: 'dealValue', crmProperty: 'amount', direction: 'both', enabled: true },
      ],
    };
    const leads = [
      {
        leadId: 'l1', listId: 'list_1', email: 'a@b.com', firstName: 'A', dealValue: '100',
        syncMetadata: { hubspot_contact_id: 'c1', hubspot_deal_id: 'deal_existing' },
      },
    ];

    await adapter.pushLeads(auth, leads, config);

    expect(mockUpdateDeal).toHaveBeenCalledTimes(1);
    expect(mockUpdateDeal).toHaveBeenCalledWith('deal_existing', expect.objectContaining({ pipeline: 'pipe_new' }));
    expect(mockCreateDeal).not.toHaveBeenCalled();
  });

  it('does not inject a pipeline on update when none is configured', async () => {
    const config: ExternalCrmSyncConfig = {
      ...makeConfig(),
      dealFieldMapping: [
        { agentwebField: 'dealValue', crmProperty: 'amount', direction: 'both', enabled: true },
      ],
    };
    const leads = [
      {
        leadId: 'l1', listId: 'list_1', email: 'a@b.com', firstName: 'A', dealValue: '100',
        syncMetadata: { hubspot_contact_id: 'c1', hubspot_deal_id: 'deal_existing' },
      },
    ];

    await adapter.pushLeads(auth, leads, config);

    expect(mockUpdateDeal).toHaveBeenCalledTimes(1);
    const props = mockUpdateDeal.mock.calls[0][1];
    expect(props.pipeline).toBeUndefined();
  });
});

describe('HubspotAdapter.pushLeads — property names (ENG-3401)', () => {
  let adapter: HubspotAdapter;
  const config = (custom: FieldMapping[], contact: FieldMapping[] = contactMapping): ExternalCrmSyncConfig => ({
    provider: 'hubspot', listId: 'list_1', userId: 'user_1', apiKeyEncrypted: 'enc', autoSyncEnabled: false,
    contactFieldMapping: contact, dealFieldMapping: [], customFieldMapping: custom,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUpsertContact.mockResolvedValue({ contactId: 'c1', isNew: true });
    mockResolveContactPropertyName.mockReset().mockResolvedValue(null);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list_1', name: 'Q1 Outbound' });
    adapter = new HubspotAdapter();
  });

  it('a label mapping writes to the existing property that has that label (never to a reshaped, new one)', async () => {
    mockResolveContactPropertyName.mockImplementation(async (k: string) => (k === 'Lead Source / Campaign' ? 'lead_source___campaign' : null));
    const result = await adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', customFields: { source: 'AgentWeb' } }], config([
      { agentwebField: 'source', crmProperty: 'Lead Source / Campaign', direction: 'push', enabled: true },
    ]));
    expect(mockEnsureContactProperty).toHaveBeenCalledWith('lead_source___campaign', expect.any(String));
    expect(mockEnsureContactProperty).not.toHaveBeenCalledWith('Lead Source / Campaign', expect.any(String));
    expect(mockUpsertContact).toHaveBeenCalledWith(expect.objectContaining({ customFields: expect.objectContaining({ lead_source___campaign: 'AgentWeb' }) }));
    expect(result.errorCount).toBe(0);
  });

  it('a label that two properties share stops the push with a clear error instead of guessing', async () => {
    mockResolveContactPropertyName.mockRejectedValue(new Error('HubSpot property label "Segment" matches more than one contact property (a, b); map it by internal name'));
    await expect(adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', customFields: { seg: 'x' } }], config([
      { agentwebField: 'seg', crmProperty: 'Segment', direction: 'push', enabled: true },
    ]))).rejects.toThrow(/more than one contact property/);
    expect(mockUpsertContact).not.toHaveBeenCalled();
  });

  it('an internal name the customer mapped is not overwritten by a label that normalizes to the same property', async () => {
    const result = await adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', company: 'Acme', customFields: { parentOrg: 'Globex' } }], config(
      [{ agentwebField: 'parentOrg', crmProperty: 'Company', direction: 'push', enabled: true }],
      [...contactMapping, { agentwebField: 'company', crmProperty: 'company', direction: 'both', enabled: true }],
    ));
    const sent = mockUpsertContact.mock.calls[0][0];
    expect(sent.company).toBe('Acme');
    expect(result.errorCount).toBe(0);
  });

  it('the internal-name key keeps the property even when it is EMPTY on this lead (the other key never takes over)', async () => {
    await adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', company: '', customFields: { parentOrg: 'Globex' } }], config(
      [{ agentwebField: 'parentOrg', crmProperty: 'Company', direction: 'push', enabled: true }],
      [...contactMapping, { agentwebField: 'company', crmProperty: 'company', direction: 'both', enabled: true }],
    ));
    const sent = mockUpsertContact.mock.calls[0][0];
    expect(sent.company).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain('Globex');
  });

  it('a label that resolves to a standard property does not overwrite the value of the default mapping when that one is empty', async () => {
    mockResolveContactPropertyName.mockImplementation(async (k: string) => (k === 'Job Title' ? 'jobtitle' : null));
    await adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', title: '', customFields: { headline: 'Helping brokers scale' } }], config(
      [{ agentwebField: 'headline', crmProperty: 'Job Title', direction: 'push', enabled: true }],
      [...contactMapping, { agentwebField: 'title', crmProperty: 'jobtitle', direction: 'both', enabled: true }],
    ));
    expect(JSON.stringify(mockUpsertContact.mock.calls[0][0])).not.toContain('Helping brokers scale');
  });

  it('the same key mapped twice still lets the later mapping win (unchanged behaviour)', async () => {
    await adapter.pushLeads(auth, [{ leadId: 'l1', listId: 'list_1', email: 'a@b.co', firstName: 'Pat', customFields: { nick: 'Patty' } }], config(
      [{ agentwebField: 'nick', crmProperty: 'firstname', direction: 'push', enabled: true }],
    ));
    expect(mockUpsertContact.mock.calls[0][0].firstName ?? mockUpsertContact.mock.calls[0][0].firstname).toBe('Patty');
  });
});

