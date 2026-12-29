/**
 * PR #4320 (TeroAI): finalize + connect end to end, with Meta Graph (fetch/axios)
 * and persistence mocked. Asserts what gets SAVED and the resulting capability,
 * not just the health-check result.
 */
jest.mock('../utils/secretsManager', () => ({
    getMetaCredentials: jest.fn().mockResolvedValue({ clientId: 'app', clientSecret: 'secret' }),
    getInstagramCredentials: jest.fn(),
}));
const sessions = new Map<string, any>();
jest.mock('../services/db', () => ({
    oauthSessionDb: {
        save: jest.fn(async (s: any) => { sessions.set(s.sessionId, s); }),
        get: jest.fn(async (id: string, userId: string) => {
            const s = sessions.get(id);
            return s && s.userId === userId ? s : null;
        }),
    },
}));
let existing: any = null;
const saved: any[] = [];
jest.mock('../services/connectedAccountsDb', () => ({
    getAccountById: jest.fn(async () => existing),
    createAccount: jest.fn(async (_u: string, platform: string, acc: any) => {
        const rec = { platform, ...acc };
        saved.push(rec);
        return rec;
    }),
}));
jest.mock('../services/metaConnectionHandoff', () => ({
    raiseMetaConnectionHandoff: jest.fn(),
    verifyMetaAdAccountReadBack: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/journeyMilestones', () => ({ zomaMilestone: jest.fn() }));
jest.mock('../services/approvalInboxCustomerNotify', () => ({ safeAutoResolveCredentialDecision: jest.fn() }));
jest.mock('axios', () => ({ get: jest.fn(async () => ({ data: { access_token: 'tok', expires_in: 3600 } })), post: jest.fn() }));

import { finalizeMetaOAuth, connectMetaAdAccounts } from '../services/metaOAuthFinalize';
import { metaService } from '../services/metaService';
import { describeMetaAdsCapability, getAccessiblePageIds } from '../utils/metaAdsScope';
import { assertMetaPageAccessForCreate } from '../mcp/metaToolkitWrites';

const ADS_SCOPES = ['ads_read', 'ads_management', 'pages_show_list', 'business_management'];

/** Graph router: /me/accounts empty (Business Manager case) + configurable debug_token / Page reads. */
function graph(opts: { targetIds?: unknown[] | 'omit'; readable: string[]; timeout?: string[]; permissionsDelayMs?: number; permissionsTimeout?: boolean }) {
    return jest.spyOn(global, 'fetch').mockImplementation(async (url: any, init?: any) => {
        const u = String(url);
        const body = (b: any) => ({ json: async () => b }) as any;
        if (u.includes('/me/accounts')) return body({ data: [] });
        if (u.includes('/me/permissions')) {
            if (opts.permissionsTimeout) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
            if (opts.permissionsDelayMs) {
                // Honour the real AbortSignal.timeout the code passes.
                await new Promise<void>((resolve, reject) => {
                    const t = setTimeout(resolve, opts.permissionsDelayMs);
                    init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason); });
                });
            }
            return body({ data: ADS_SCOPES.map(permission => ({ permission, status: 'granted' })) });
        }
        if (u.includes('/debug_token')) {
            const scope: any = { scope: 'pages_show_list' };
            if (opts.targetIds !== 'omit') scope.target_ids = opts.targetIds;
            return body({ data: { granular_scopes: [scope] } });
        }
        const id = u.split(/graph\.facebook\.com\/v[\d.]+\//)[1].split('?')[0];
        if (opts.timeout?.includes(id)) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return body(opts.readable.includes(id) ? { id, name: `Page ${id}` } : { error: { message: 'no access' } });
    });
}

async function connect() {
    const fin: any = await finalizeMetaOAuth({ userId: 'u1', code: 'c', flow: 'marketing' });
    const res = await connectMetaAdAccounts({
        userId: 'u1',
        adAccounts: [{ account_id: '40202907319352521', name: 'TeroAI', currency: 'USD', account_status: 1 } as any],
        tokenSessionId: fin.tokenSessionId,
    });
    const acc = saved[saved.length - 1];
    return { fin, res, acc, cap: describeMetaAdsCapability(acc) };
}

describe('Meta connect with Business Manager-granted Pages (/me/accounts empty)', () => {
    let fetchSpy: jest.SpyInstance;
    beforeEach(() => {
        sessions.clear(); saved.length = 0; existing = null;
        jest.spyOn(metaService, 'getGrantedScopes').mockResolvedValue(ADS_SCOPES);
        jest.spyOn(metaService, 'getAdAccounts').mockResolvedValue([{ account_id: '40202907319352521', name: 'TeroAI' } as any]);
        jest.spyOn(metaService, 'getExistingAdPageIds').mockResolvedValue([]);
    });
    afterEach(() => { fetchSpy?.mockRestore(); jest.restoreAllMocks(); });

    it('saves the granted Page and stays ads-capable', async () => {
        fetchSpy = graph({ targetIds: ['1499619153225877'], readable: ['1499619153225877'] });
        const { acc, cap, res } = await connect();
        expect(acc.config.has_meta_pages).toBe(true);
        expect(acc.config.accessible_page_ids).toEqual(['1499619153225877']);
        expect(acc.config.meta_page_health_error).toBeUndefined();
        expect(cap.ads_capable).toBe(true);
        expect(res.accountsMissingPages).toEqual([]);
    });

    it('ENG-3238: does not fetch or log the Facebook user ID, keeps the Page ID log', async () => {
        fetchSpy = graph({ targetIds: ['1499619153225877'], readable: ['1499619153225877'] });
        const logSpy = jest.spyOn(console, 'log');
        await connect();
        expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/me?fields=id'))).toBe(false);
        const lines = logSpy.mock.calls.map(c => c.join(' '));
        expect(lines.some(l => l.includes('facebook_user_id'))).toBe(false);
        expect(lines.some(l => l.includes('page_ids=1499619153225877'))).toBe(true);
    });

    it('case 1: one of two Pages unreadable -> keeps the readable one, ads-capable, not blocked (even on reconnect over has_meta_pages:false)', async () => {
        existing = { config: { has_meta_pages: false, accessible_page_ids: [] } };
        fetchSpy = graph({ targetIds: ['111', '222'], readable: ['111'] });
        const { acc, cap, res } = await connect();
        expect(acc.config.has_meta_pages).toBe(true);
        expect(acc.config.accessible_page_ids).toEqual(['111']);
        expect(acc.config.meta_page_health_error).toBeUndefined();
        expect(cap.ads_capable).toBe(true);
        expect(cap.can_create_ads).not.toBe(false);
        expect(res.accountsMissingPages).toEqual([]);
    });

    it('one Page read + one timeout -> keeps the read Page, flags the list incomplete, no wrong-Page verdict (PR #4320 follow-up)', async () => {
        // Existing ads run under the Page that timed out: on an incomplete list a
        // miss proves nothing, so the account must NOT be marked wrong-Page.
        jest.spyOn(metaService, 'getExistingAdPageIds').mockResolvedValue(['222']);
        fetchSpy = graph({ targetIds: ['111', '222'], readable: ['111'], timeout: ['222'] });
        const { acc, cap, res } = await connect();
        expect(acc.config.has_meta_pages).toBe(true);
        expect(acc.config.accessible_page_ids).toEqual(['111']);
        expect(acc.config.meta_pages_incomplete).toBe(true);
        expect(acc.config.existing_ads_page_id).toBeUndefined();
        expect(metaService.getExistingAdPageIds).not.toHaveBeenCalled();
        expect(res.accountsMissingPages).toEqual([]);
        expect(cap.can_create_ads).not.toBe(false);
        // The per-Page create gate must treat a lower-bound list as unknown.
        expect(getAccessiblePageIds(acc.config)).toBeUndefined();
    });

    it('complete Page list -> no incomplete flag, wrong-Page verdict still runs', async () => {
        jest.spyOn(metaService, 'getExistingAdPageIds').mockResolvedValue(['999']);
        fetchSpy = graph({ targetIds: ['111'], readable: ['111'] });
        const { acc, res } = await connect();
        expect(acc.config.meta_pages_incomplete).toBeUndefined();
        expect(acc.config.has_meta_pages).toBe(false);
        expect(acc.config.existing_ads_page_id).toBe('999');
        expect(res.accountsMissingPages).toEqual(['TeroAI']);
    });

    it('all Pages unreadable -> Page access unknown: reads stay ads_capable, creation gated, no ads-permission warning', async () => {
        fetchSpy = graph({ targetIds: ['222'], readable: [] });
        const { acc, cap } = await connect();
        expect(acc.config.meta_page_health_error).toMatch(/no granted Page could be read/);
        expect(acc.config.meta_oauth_health_error).toBeUndefined();
        expect(cap.ads_capable).toBe(true);
        expect(cap.can_create_ads).toBe(false);
        expect(cap.capability_warning).toMatch(/Facebook Pages/);
    });

    it.each([['omitted', 'omit' as const, 'has no target_ids'], ['empty', [] as unknown[], 'has no usable id in target_ids']])(
        'case 2: target_ids %s -> previous behaviour, the "no Page" blocker with fix steps',
        async (_label, targetIds, shape) => {
            const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
            fetchSpy = graph({ targetIds, readable: [] });
            const { acc, cap, res } = await connect();
            const lines = log.mock.calls.map((c) => String(c[0]));
            log.mockRestore();
            // ENG-3240: the log says which of the two Meta sent.
            expect(lines).toContain(`[MetaService] getPages granular fallback: no Page ids, pages_show_list ${shape}`);
            expect(acc.config.has_meta_pages).toBe(false);
            expect(acc.config.meta_page_health_error).toBeUndefined();
            expect(cap.ads_capable).toBe(true);
            expect(cap.can_create_ads).toBe(false);
            expect(res.accountsMissingPages).toEqual(['TeroAI']);
        },
    );

    it('case 3: numeric target_ids are read, saved as strings', async () => {
        fetchSpy = graph({ targetIds: [1499619153225877], readable: ['1499619153225877'] });
        const { acc, cap } = await connect();
        expect(acc.config.accessible_page_ids).toEqual(['1499619153225877']);
        expect(cap.ads_capable).toBe(true);
    });

    it('/me/permissions answering in 6s (slower than the old 5s limit) still connects cleanly', async () => {
        fetchSpy = graph({ targetIds: ['1499619153225877'], readable: ['1499619153225877'], permissionsDelayMs: 6000 });
        const { acc, cap } = await connect();
        expect(acc.config.meta_oauth_health_error).toBeUndefined();
        expect(cap.ads_capable).toBe(true);
        expect(cap.capability_warning).toBeUndefined();
    }, 20000);

    it('/me/permissions slower than the 15s limit, debug_token scopes known -> no OAuth health error, still ads-capable', async () => {
        fetchSpy = graph({ targetIds: ['1499619153225877'], readable: ['1499619153225877'], permissionsTimeout: true });
        const { acc, cap } = await connect();
        expect(acc.config.meta_oauth_health_error).toBeUndefined();
        expect(acc.config.granted_scopes).toEqual(ADS_SCOPES);
        expect(cap.ads_capable).toBe(true);
    });

    it('/me/permissions times out AND debug_token scopes unknown -> OAuth health error is still recorded', async () => {
        (metaService.getGrantedScopes as jest.Mock).mockResolvedValue(undefined);
        fetchSpy = graph({ targetIds: ['1499619153225877'], readable: ['1499619153225877'], permissionsTimeout: true });
        const { acc, cap } = await connect();
        expect(acc.config.meta_oauth_health_error).toMatch(/timeout/);
        expect(cap.ads_capable).toBe(false);
    });

    describe('reconnect over a recorded wrong-Page block, incomplete list', () => {
        const blocked = () => ({ config: { has_meta_pages: false, existing_ads_page_id: '357155994139096', accessible_page_ids: [] } });

        it('stored Page unreadable -> keeps has_meta_pages:false and the Page ID (same as main)', async () => {
            existing = blocked();
            fetchSpy = graph({ targetIds: ['1499619153225877', '999'], readable: ['1499619153225877'], timeout: ['999'] });
            const { acc, cap, res } = await connect();
            expect(acc.config.meta_pages_incomplete).toBe(true);
            expect(acc.config.has_meta_pages).toBe(false);
            expect(acc.config.existing_ads_page_id).toBe('357155994139096');
            expect(cap.can_create_ads).toBe(false);
            expect(cap.capability_warning).toContain('357155994139096');
            expect(res.accountsMissingPages).toEqual(['TeroAI']);
        });

        it('no Page readable -> keeps has_meta_pages:false and the Page ID (ENG-3237)', async () => {
            existing = blocked();
            fetchSpy = graph({ targetIds: ['222'], readable: [] });
            const { acc, cap, res } = await connect();
            expect(acc.config.meta_page_health_error).toMatch(/no granted Page could be read/);
            expect(acc.config.has_meta_pages).toBe(false);
            expect(acc.config.existing_ads_page_id).toBe('357155994139096');
            expect(cap.can_create_ads).toBe(false);
            // Once a later check clears the lookup error, the warning still names the Page.
            const { meta_page_health_error: _cleared, ...later } = acc.config;
            expect(describeMetaAdsCapability({ ...acc, config: later }).capability_warning).toContain('357155994139096');
            expect(res.accountsMissingPages).toEqual(['TeroAI']);
        });

        it('no Page readable -> the carried-over list keeps its count, so a named Page still reaches Meta (ENG-3237)', async () => {
            existing = { config: { ...blocked().config, accessible_page_ids: ['1499619153225877'], meta_page_count: 1, meta_pages_incomplete: true } };
            fetchSpy = graph({ targetIds: ['222'], readable: [] });
            const { acc } = await connect();
            expect(acc.config.accessible_page_ids).toEqual(['1499619153225877']);
            expect(acc.config.meta_page_count).toBe(1);
            await expect(assertMetaPageAccessForCreate(
                [{ ...acc, account_id: '1', config: { ...acc.config, ad_account_id: '1' } } as any], '1', { pageId: '357155994139096' },
            )).resolves.toBeUndefined();
        });

        it('confirmed zero Pages -> drops the stored Page ID, the plain "no Page" blocker applies', async () => {
            existing = blocked();
            fetchSpy = graph({ targetIds: [], readable: [] });
            const { acc } = await connect();
            expect(acc.config.has_meta_pages).toBe(false);
            expect(acc.config.existing_ads_page_id).toBeUndefined();
            expect(acc.config.meta_page_count).toBe(0);
        });

        it('stored Page readable -> lifts the block', async () => {
            existing = blocked();
            fetchSpy = graph({ targetIds: ['357155994139096', '999'], readable: ['357155994139096'], timeout: ['999'] });
            const { acc, cap, res } = await connect();
            expect(acc.config.meta_pages_incomplete).toBe(true);
            expect(acc.config.has_meta_pages).toBe(true);
            expect(acc.config.existing_ads_page_id).toBeUndefined();
            expect(cap.can_create_ads).not.toBe(false);
            expect(res.accountsMissingPages).toEqual([]);
        });
    });

    describe('reconnect when the ad-Page lookup fails on a complete list (ENG-3237)', () => {
        const E = '357155994139096';
        const blocked = () => ({ config: { has_meta_pages: false, existing_ads_page_id: E, accessible_page_ids: [] } });
        const lookup = (answer: string[] | undefined) =>
            jest.spyOn(metaService, 'getExistingAdPageIds').mockResolvedValue(answer);

        it('recorded Page not readable -> keeps has_meta_pages:false and the Page ID', async () => {
            existing = blocked();
            lookup(undefined);
            fetchSpy = graph({ targetIds: ['111'], readable: ['111'] });
            const { acc, cap, res } = await connect();
            expect(acc.config.meta_pages_incomplete).toBeUndefined();
            expect(acc.config.accessible_page_ids).toEqual(['111']);
            expect(acc.config.has_meta_pages).toBe(false);
            expect(acc.config.existing_ads_page_id).toBe(E);
            expect(cap.can_create_ads).toBe(false);
            expect(res.accountsMissingPages).toEqual(['TeroAI']);
        });

        it('recorded Page now readable -> lifts the block', async () => {
            existing = blocked();
            lookup(undefined);
            fetchSpy = graph({ targetIds: [E], readable: [E] });
            const { acc } = await connect();
            expect(acc.config.has_meta_pages).toBe(true);
            expect(acc.config.existing_ads_page_id).toBeUndefined();
        });

        it('successful empty answer -> lifts the block', async () => {
            existing = blocked();
            lookup([]);
            fetchSpy = graph({ targetIds: ['111'], readable: ['111'] });
            const { acc } = await connect();
            expect(acc.config.has_meta_pages).toBe(true);
            expect(acc.config.existing_ads_page_id).toBeUndefined();
        });

        it('no recorded verdict -> a failed lookup creates none', async () => {
            lookup(undefined);
            fetchSpy = graph({ targetIds: ['111'], readable: ['111'] });
            const { acc } = await connect();
            expect(acc.config.has_meta_pages).toBe(true);
            expect(acc.config.existing_ads_page_id).toBeUndefined();
        });
    });
});
