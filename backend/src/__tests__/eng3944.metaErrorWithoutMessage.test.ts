/**
 * ENG-3944: Meta's SDK error has `message: undefined` when Meta's answer has no message, for example HTTP 408 with `{}`.
 * An archive, delete or copy then threw "Cannot read properties of undefined", and an empty message read as "accepted".
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';

const metaError = (message: string | undefined, status: number) =>
  Object.assign(new Error(), { message, status, response: { status, data: {} } });

/** `after`: what the read-back finds once the change was sent; null = it can't be read. */
async function confirm(action: 'ARCHIVE' | 'DELETE' | 'COPY', error: Error, after: { status: string } | null) {
  const node = { id: '900', name: 'Spring', status: 'PAUSED', effective_status: 'PAUSED' };
  let sent = false;
  const change = async () => { sent = true; throw error; };
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_management'] } }],
    readNode: async () => {
      if (sent && !after) throw new Error('down');
      return sent ? { ...node, ...after } : node;
    },
    recentSpend: async () => 0,
    archive: change, remove: change, copy: change,
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
    shadowClassify: () => undefined,
  } as unknown as MetaToolkitLifecycleDeps;
  const args = { entity_type: 'CAMPAIGN', action, account_id: '111', campaign_id: '900' };
  const preview: any = await executeMetaToolkitLifecycle('u1', args, deps);
  return await executeMetaToolkitLifecycle('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps) as any;
}

const UNCHANGED = { status: 'PAUSED' };

describe.each([['no message', undefined], ['an empty message', '']])('ENG-3944: a Meta error with %s', (_n, message) => {
  it.each(['ARCHIVE', 'DELETE', 'COPY'] as const)('%s: a refusal that changed nothing is FAILED', async (action) => {
    const r = await confirm(action, metaError(message, 400), UNCHANGED);
    expect(r).toMatchObject({ success: false, status: 'FAILED', message: `Meta refused the ${action}: Meta request failed. Nothing was changed.` });
    expect(r.verification).toBeUndefined();
  });

  // The gateway records and bills a change that has a `verification`.
  it.each([['ARCHIVE', 408], ['DELETE', 408], ['COPY', 408], ['ARCHIVE', 503], ['DELETE', 503], ['COPY', 503]] as const)(
    '%s: a %i that the read-back cannot settle is UNCONFIRMED', async (action, status) => {
      const r = await confirm(action, metaError(message, status), null);
      expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED', meta_message: 'Meta request failed', code: status });
      expect(r.message).toContain('returned an error (Meta request failed)');
    });

  it.each([['ARCHIVE', 'ARCHIVED'], ['DELETE', 'DELETED']] as const)('%s: a 408 that did apply is CONFIRMED', async (action, status) => {
    expect(await confirm(action, metaError(message, 408), { status })).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });
});

it.each(['ARCHIVE', 'DELETE', 'COPY'] as const)("%s: Meta's own message is still what the answer says", async (action) => {
  expect(await confirm(action, metaError('Invalid parameter', 400), UNCHANGED))
    .toMatchObject({ status: 'FAILED', message: `Meta refused the ${action}: Invalid parameter. Nothing was changed.` });
});

describe("an answer that is not JSON: the parser's text is not shown", () => {
  // What metaService throws when Meta's SDK cannot parse the answer (markUnreadableMetaAnswer); it has no HTTP status.
  const unreadable = () => new SyntaxError(`Meta's answer could not be read: Unexpected token 'w', "whatever" is not valid JSON`);

  it.each(['ARCHIVE', 'DELETE'] as const)('%s: nothing changed', async (action) => {
    expect(await confirm(action, unreadable(), UNCHANGED))
      .toMatchObject({ status: 'FAILED', message: `Meta refused the ${action}: Meta's answer could not be read. Nothing was changed.` });
  });

  it.each(['ARCHIVE', 'DELETE', 'COPY'] as const)('%s: the read-back cannot settle it', async (action) => {
    const r = await confirm(action, unreadable(), null);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED', meta_message: "Meta's answer could not be read" });
    expect(r.message).not.toContain('Unexpected token');
  });
});
