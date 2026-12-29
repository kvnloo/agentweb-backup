
import { MetaService } from '../services/metaService';
import { FacebookAdsApi, AdAccount, Campaign, AdSet, AdCreative, Ad, CustomAudience, User } from 'facebook-nodejs-business-sdk';

// Mock the facebook-nodejs-business-sdk
jest.mock('facebook-nodejs-business-sdk', () => {
    return {
        FacebookAdsApi: {
            init: jest.fn(),
        },
        AdAccount: jest.fn().mockImplementation(() => ({
            getCampaigns: jest.fn(),
            createCampaign: jest.fn(),
            getAdSets: jest.fn(),
            createAdSet: jest.fn(),
            getAdCreatives: jest.fn(),
            createAdCreative: jest.fn(),
            getAds: jest.fn(),
            createAd: jest.fn(),
            createAdImage: jest.fn(),
            createAdVideo: jest.fn(),
            getCustomAudiences: jest.fn(),
            createCustomAudience: jest.fn(),
            getTargetingSearch: jest.fn(),
            getInsights: jest.fn(),
            getAdsPixels: jest.fn(),
        })),
        Campaign: jest.fn().mockImplementation(() => ({
            get: jest.fn(),
            update: jest.fn(),
            delete: jest.fn(),
        })),
        AdSet: jest.fn().mockImplementation(() => ({
            get: jest.fn(),
            update: jest.fn(),
            delete: jest.fn(),
        })),
        // AdCreative typically doesn't have update/delete in this service yet
        AdCreative: Object.assign(
            jest.fn().mockImplementation(() => ({
                get: jest.fn(),
            })),
            {
                Fields: {
                    name: 'name',
                    object_story_spec: 'object_story_spec',
                }
            }
        ),
        Ad: jest.fn().mockImplementation(() => ({
            update: jest.fn(),
            delete: jest.fn(),
        })),
        CustomAudience: jest.fn().mockImplementation(() => ({
            createUser: jest.fn(),
        })),
        User: jest.fn().mockImplementation(() => ({
            getAdAccounts: jest.fn(),
            getAccounts: jest.fn(),
            get: jest.fn(),
        })),
    };
});

jest.mock('../utils/secretsManager', () => ({
    getMetaCredentials: jest.fn(),
}));

// Mock static fields that are used in code
// @ts-ignore
AdSet.Fields = {
    name: 'name',
    campaign_id: 'campaign_id',
    billing_event: 'billing_event',
    optimization_goal: 'optimization_goal',
    targeting: 'targeting',
    status: 'status',
    daily_budget: 'daily_budget',
    lifetime_budget: 'lifetime_budget',
    bid_strategy: 'bid_strategy',
    bid_amount: 'bid_amount',
    start_time: 'start_time',
    end_time: 'end_time',
    promoted_object: 'promoted_object',
};

// @ts-ignore
Ad.Fields = {
    name: 'name',
    adset_id: 'adset_id',
    creative: 'creative',
    status: 'status',
};

// @ts-ignore
Ad.Status = {
    paused: 'PAUSED',
};

describe('MetaService', () => {
    let service: MetaService;
    const mockAccessToken = 'mock_access_token';
    const mockAdAccountId = '1234567890';

    beforeEach(() => {
        service = MetaService.getInstance();
        jest.clearAllMocks();
    });

    describe('Campaign Operations', () => {
        it('should get a single campaign', async () => {
             // Graph returns `account_id` because getCampaign now asks for it in the same call
             // to verify ownership; it is stripped before the caller sees the payload.
             const mockCampaignData = { id: 'camp_1', name: 'Campaign 1' };
             const mockGet = jest.fn().mockResolvedValue({
                 _data: { ...mockCampaignData, account_id: mockAdAccountId },
             });
             (Campaign as unknown as jest.Mock).mockImplementation(() => ({
                 get: mockGet,
             }));
 
             const result = await service.getCampaign(mockAdAccountId, mockAccessToken, 'camp_1');
 
             expect(Campaign).toHaveBeenCalledWith('camp_1');
             expect(mockGet).toHaveBeenCalled();
             expect(result).toEqual(mockCampaignData);
        });

        /*
         * getCampaign accepted `adAccountId` and never used it. A node id is global, so it
         * returned any campaign the token could reach — and one caller renders the result's NAME
         * into the confirmation prompt a user approves, so an id from another ad account
         * disclosed that account's campaign name to this user.
         */
        it('refuses a campaign owned by a different ad account, without naming the owner', async () => {
             const mockGet = jest.fn().mockResolvedValue({
                 _data: { id: 'camp_1', name: "Other tenant's campaign", account_id: '9998887776' },
             });
             (Campaign as unknown as jest.Mock).mockImplementation(() => ({ get: mockGet }));

             await expect(
                 service.getCampaign(mockAdAccountId, mockAccessToken, 'camp_1'),
             ).rejects.toThrow(/not available in the selected ad account/i);

             /*
              * Asserted on the MESSAGE. `rejects.toThrow(expect.not.stringContaining(x))` reads
              * like a check on the text and is not one: jest hands `toThrow` the Error OBJECT,
              * so `stringContaining` is false for every error and its negation is
              * unconditionally true. An error whose message literally contained '9998887776'
              * passed it, so the no-oracle property — the whole reason this guard refuses
              * generically instead of explaining itself — pinned nothing.
              */
             let refusal = '';
             try {
                 await service.getCampaign(mockAdAccountId, mockAccessToken, 'camp_1');
                 throw new Error('expected the cross-account read to be refused');
             } catch (err: any) {
                 refusal = String(err?.message ?? err);
             }
             expect(refusal).toMatch(/not available in the selected ad account/i);
             expect(refusal).not.toContain('9998887776');
             expect(refusal).not.toContain('act_9998887776');
        });

        it('should list campaigns', async () => {
            const mockCampaigns = [{ _data: { id: 'camp_1', name: 'Campaign 1' } }];
            const mockGetCampaigns = jest.fn().mockResolvedValue(mockCampaigns);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getCampaigns: mockGetCampaigns,
            }));

            const result = await service.listCampaigns(mockAdAccountId, mockAccessToken);

            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(mockGetCampaigns).toHaveBeenCalled();
            // ENG-1625: LIST now paginates and returns completeness metadata rather than a
            // bare array.
            expect(result.campaigns).toEqual([{ id: 'camp_1', name: 'Campaign 1' }]);
            expect(result.truncated).toBe(false);
        });

        it('should create a campaign', async () => {
            const mockCampaignData = { id: 'camp_new', name: 'New Campaign' };
            const mockCreateCampaign = jest.fn().mockResolvedValue({ _data: mockCampaignData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createCampaign: mockCreateCampaign,
            }));

            const params = {
                name: 'New Campaign',
                objective: 'OUTCOME_TRAFFIC',
                status: 'PAUSED',
                special_ad_categories: [],
            };

            const result = await service.createCampaign(mockAdAccountId, mockAccessToken, params);

            expect(mockCreateCampaign).toHaveBeenCalledWith(['id'], expect.objectContaining({
                name: 'New Campaign',
                objective: 'OUTCOME_TRAFFIC',
            }));
            expect(result).toEqual(mockCampaignData);
        });

        it('should update a campaign', async () => {
            const mockUpdate = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (Campaign as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                update: mockUpdate,
            }));

            const campaignId = 'camp_123';
            const params = { name: 'Updated Campaign Name' };

            const result = await service.updateCampaign(mockAccessToken, campaignId, params, mockAdAccountId);

            expect(Campaign).toHaveBeenCalledWith(campaignId);
            expect(mockUpdate).toHaveBeenCalledWith([], params);
            expect(result).toEqual({ success: true });
        });

        it('should delete a campaign', async () => {
            const mockDelete = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (Campaign as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                delete: mockDelete,
            }));

            const campaignId = 'camp_123';

            const result = await service.deleteCampaign(mockAccessToken, campaignId, mockAdAccountId);

            expect(Campaign).toHaveBeenCalledWith(campaignId);
            expect(mockDelete).toHaveBeenCalledWith([], {});
            expect(result).toEqual({ success: true });
        });
    });

    describe('Ad Set Operations', () => {
        it('should list ad sets', async () => {
            const mockAdSets = [{ _data: { id: 'adset_1', name: 'Ad Set 1' } }];
            const mockGetAdSets = jest.fn().mockResolvedValue(mockAdSets);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdSets: mockGetAdSets,
            }));

            const result = await service.listAdSets(mockAdAccountId, mockAccessToken);

            expect(mockGetAdSets).toHaveBeenCalled();
            // ENG-1625: LIST now paginates and returns completeness metadata rather than a
            // bare array.
            expect(result.adSets).toEqual([{ id: 'adset_1', name: 'Ad Set 1' }]);
            expect(result.truncated).toBe(false);
        });

        it('should create an ad set', async () => {
            const mockAdSetData = { id: 'adset_new', name: 'New Ad Set' };
            const mockCreateAdSet = jest.fn().mockResolvedValue({ _data: mockAdSetData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdSet: mockCreateAdSet,
            }));

            const params = {
                name: 'New Ad Set',
                campaign_id: 'camp_123',
                billing_event: 'IMPRESSIONS',
                optimization_goal: 'REACH',
                targeting: { geo_locations: { countries: ['US'] } },
                daily_budget: 1000,
                status: 'PAUSED',
            };

            const result = await service.createAdSet(mockAdAccountId, mockAccessToken, params);

            // ENG-600 live-test finding: requesting zero fields back means Meta's
            // real create response only echoes {id} — every caller that reads
            // adSet.name off the result (e.g. the success message string) got
            // literal "undefined" against the live API, even though mocked tests
            // never caught it (the mock always returns the full object regardless
            // of what fields were requested).
            expect(mockCreateAdSet).toHaveBeenCalledWith(
                expect.arrayContaining(['id', 'name']),
                expect.objectContaining({
                    name: 'New Ad Set',
                    campaign_id: 'camp_123',
                })
            );
            expect(result).toEqual(mockAdSetData);
        });

        it.each(['', null])('leaves an empty destination_type (%p) out of the Meta payload (ENG-3953)', async (destination_type) => {
            const mockCreateAdSet = jest.fn().mockResolvedValue({ _data: { id: 'adset_dt' } });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({ createAdSet: mockCreateAdSet }));
            await service.createAdSet(mockAdAccountId, mockAccessToken, {
                name: 'AS', campaign_id: 'c1', billing_event: 'IMPRESSIONS', optimization_goal: 'REACH',
                targeting: { geo_locations: { countries: ['US'] } }, daily_budget: 1000, destination_type,
            } as any);
            expect(mockCreateAdSet.mock.calls[0][1]).not.toHaveProperty('destination_type');
        });

        it('forwards destination_type to the Meta payload when provided (ENG-415)', async () => {
            const mockCreateAdSet = jest.fn().mockResolvedValue({ _data: { id: 'adset_dt' } });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdSet: mockCreateAdSet,
            }));

            await service.createAdSet(mockAdAccountId, mockAccessToken, {
                name: 'AS',
                campaign_id: 'c1',
                billing_event: 'IMPRESSIONS',
                optimization_goal: 'OFFSITE_CONVERSIONS',
                targeting: { geo_locations: { countries: ['US'] } },
                daily_budget: 1000,
                destination_type: 'WEBSITE',
            });

            expect(mockCreateAdSet.mock.calls[0][1]).toEqual(expect.objectContaining({ destination_type: 'WEBSITE' }));
        });

        it('omits destination_type from the payload when not provided (ENG-415)', async () => {
            const mockCreateAdSet = jest.fn().mockResolvedValue({ _data: { id: 'adset_no_dt' } });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdSet: mockCreateAdSet,
            }));

            await service.createAdSet(mockAdAccountId, mockAccessToken, {
                name: 'AS',
                campaign_id: 'c1',
                billing_event: 'IMPRESSIONS',
                optimization_goal: 'REACH',
                targeting: { geo_locations: { countries: ['US'] } },
                daily_budget: 1000,
            });

            const payload = mockCreateAdSet.mock.calls[0][1];
            expect(payload).not.toHaveProperty('destination_type');
        });

        it('should update an ad set', async () => {
            const mockUpdate = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (AdSet as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                update: mockUpdate,
            }));

            const adSetId = 'adset_123';
            const params = { daily_budget: 2000 };

            const result = await service.updateAdSet(mockAccessToken, adSetId, params, mockAdAccountId);

            expect(AdSet).toHaveBeenCalledWith(adSetId);
            expect(mockUpdate).toHaveBeenCalledWith([], params);
            expect(result).toEqual({ success: true });
        });

        it('should delete an ad set', async () => {
            const mockDelete = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (AdSet as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                delete: mockDelete,
            }));

            const adSetId = 'adset_123';

            const result = await service.deleteAdSet(mockAccessToken, adSetId, mockAdAccountId);

            expect(AdSet).toHaveBeenCalledWith(adSetId);
            expect(mockDelete).toHaveBeenCalledWith([], {});
            expect(result).toEqual({ success: true });
        });
    });

    describe('Ad Creative Operations', () => {
        it('should list ad creatives', async () => {
            const mockCreatives = [{ _data: { id: 'creative_1', name: 'Creative 1' } }];
            const mockGetCreatives = jest.fn().mockResolvedValue(mockCreatives);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdCreatives: mockGetCreatives,
            }));

            const result = await service.listAdCreatives(mockAdAccountId, mockAccessToken);

            expect(mockGetCreatives).toHaveBeenCalled();
            expect(result.creatives).toEqual([{ id: 'creative_1', name: 'Creative 1' }]);
            expect(result.truncated).toBe(false);
        });

        it('getExistingAdPageIds does not double the act_ prefix on an id stored with it', async () => {
            const mockGetCreatives = jest.fn().mockResolvedValue([
                { _data: { id: 'c1', object_story_spec: { page_id: 'page_9' } } },
            ]);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({ getAdCreatives: mockGetCreatives }));

            const ids = await service.getExistingAdPageIds(`act_${mockAdAccountId}`, mockAccessToken);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(AdAccount).not.toHaveBeenCalledWith(`act_act_${mockAdAccountId}`);
            expect(ids).toEqual(['page_9']);
        });

        it('getExistingAdPageIds tells a failed lookup (undefined) apart from an account with no ads ([])', async () => {
            const mockGetCreatives = jest.fn().mockRejectedValueOnce(new Error('rate limited')).mockResolvedValueOnce([]);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({ getAdCreatives: mockGetCreatives }));

            await expect(service.getExistingAdPageIds(mockAdAccountId, mockAccessToken)).resolves.toBeUndefined();
            await expect(service.getExistingAdPageIds(mockAdAccountId, mockAccessToken)).resolves.toEqual([]);
        });

        it('should create an ad creative', async () => {
            const mockCreativeData = { id: 'creative_new', name: 'New Creative' };
            const mockCreateCreative = jest.fn().mockResolvedValue({ _data: mockCreativeData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdCreative: mockCreateCreative,
            }));

            const params = {
                name: 'New Creative',
                page_id: 'page_123',
                image_url: 'http://example.com/image.jpg',
                body: 'Ad Body',
                title: 'Ad Title',
                link_url: 'http://example.com',
                call_to_action_type: 'LEARN_MORE',
            };

            const result = await service.createAdCreative(mockAdAccountId, mockAccessToken, params);

            expect(mockCreateCreative).toHaveBeenCalledWith([], expect.objectContaining({
                name: 'New Creative',
                object_story_spec: expect.objectContaining({
                    page_id: 'page_123',
                    link_data: expect.objectContaining({
                        message: 'Ad Body',
                        link: 'http://example.com',
                    }),
                }),
            }));
            expect(result).toEqual(mockCreativeData);
        });

        it('should build asset_feed_spec for a placement-customized creative', async () => {
            const mockCreativeData = { id: 'creative_pc', name: 'Placement Creative' };
            const mockCreateCreative = jest.fn().mockResolvedValue({ _data: mockCreativeData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdCreative: mockCreateCreative,
            }));

            const params = {
                name: 'Placement Creative',
                page_id: 'page_123',
                body: 'Ad Body',
                title: 'Ad Title',
                link_url: 'http://example.com',
                call_to_action_type: 'LEARN_MORE',
                placement_assets: [
                    { image_hash: 'square_hash', is_default: true },
                    { image_hash: 'vertical_hash', placements: ['story', 'reels'] },
                ],
            };

            const result = await service.createAdCreative(mockAdAccountId, mockAccessToken, params);

            expect(result).toEqual(mockCreativeData);
            const callArgs = mockCreateCreative.mock.calls[0][1];

            // asset_feed_spec must carry both images (each tagged with an adlabel)
            expect(callArgs.asset_feed_spec.images).toEqual([
                { hash: 'square_hash', adlabels: [{ name: 'asset_0' }] },
                { hash: 'vertical_hash', adlabels: [{ name: 'asset_1' }] },
            ]);

            // Copy/link/format carry across to asset_feed_spec
            expect(callArgs.asset_feed_spec.bodies).toEqual([{ text: 'Ad Body' }]);
            expect(callArgs.asset_feed_spec.titles).toEqual([{ text: 'Ad Title' }]);
            expect(callArgs.asset_feed_spec.link_urls).toEqual([{ website_url: 'http://example.com' }]);
            expect(callArgs.asset_feed_spec.ad_formats).toEqual(['SINGLE_IMAGE']);
            expect(callArgs.asset_feed_spec.call_to_action_types).toEqual(['LEARN_MORE']);
            // Placement-customization creatives must be marked optimization_type=PLACEMENT
            expect(callArgs.asset_feed_spec.optimization_type).toBe('PLACEMENT');

            // The vertical asset is scoped to story + reels placements (FB + IG positions unioned)
            const rules = callArgs.asset_feed_spec.asset_customization_rules;
            const verticalRule = rules.find((r: any) => r.image_label.name === 'asset_1');
            expect(verticalRule.customization_spec.facebook_positions).toEqual(
                expect.arrayContaining(['story', 'facebook_reels'])
            );
            expect(verticalRule.customization_spec.instagram_positions).toEqual(
                expect.arrayContaining(['story', 'reels'])
            );
            // Scoped rules must NOT carry an is_default flag
            expect(verticalRule.customization_spec.is_default).toBeUndefined();
            // Rule shape per Meta docs: no `priority` field
            expect(verticalRule.priority).toBeUndefined();

            // The square asset is the fallback rule — an EMPTY customization_spec ({}), per Meta docs
            // (NOT { is_default: true }, which Meta rejects).
            const defaultRule = rules.find((r: any) => r.image_label.name === 'asset_0');
            expect(defaultRule.customization_spec).toEqual({});

            // object_story_spec carries only the Page; all copy/link lives in asset_feed_spec
            expect(callArgs.object_story_spec.page_id).toBe('page_123');
            expect(callArgs.object_story_spec.link_data).toBeUndefined();
        });

        describe('getAdCreative', () => {
            // Meta's Graph API only returns the subfields of object_story_spec that are
            // explicitly requested via field-expansion syntax (e.g. "object_story_spec{link_data{image_hash}}").
            // Requesting the bare "object_story_spec" field omits image_hash and returns only the
            // hosted "picture" URL, even for creatives that were created from an image_hash.
            // COPY_AD relies on getAdCreative to read back image_hash so it can reuse the same
            // account-scoped hash on the copy; if the hash isn't requested, COPY_AD instead
            // re-uploads Meta's low-res preview "picture" URL, which Meta's own AdCreative
            // create endpoint rejects (error code 100, subcode 1487390).
            it('requests link_data.image_hash as an explicit subfield of object_story_spec', async () => {
                const mockGet = jest.fn().mockResolvedValue({ _data: { id: 'creative_1' } });
                (AdCreative as unknown as jest.Mock).mockImplementation(() => ({ get: mockGet }));

                await service.getAdCreative(mockAccessToken, 'creative_1');

                expect(mockGet).toHaveBeenCalled();
                const fields: string[] = mockGet.mock.calls[0][0];
                const objectStorySpecField = fields.find(f => f.startsWith('object_story_spec'));
                expect(objectStorySpecField).toBeDefined();
                expect(objectStorySpecField).toContain('link_data');
                expect(objectStorySpecField).toContain('image_hash');
            });

            it('requests video_data.image_hash as an explicit subfield of object_story_spec', async () => {
                const mockGet = jest.fn().mockResolvedValue({ _data: { id: 'creative_2' } });
                (AdCreative as unknown as jest.Mock).mockImplementation(() => ({ get: mockGet }));

                await service.getAdCreative(mockAccessToken, 'creative_2');

                const fields: string[] = mockGet.mock.calls[0][0];
                const objectStorySpecField = fields.find(f => f.startsWith('object_story_spec'));
                expect(objectStorySpecField).toContain('video_data');
                expect((objectStorySpecField ?? '').match(/image_hash/g)?.length).toBeGreaterThanOrEqual(2);
            });

            it('requests child_attachments.image_hash for carousel creatives', async () => {
                const mockGet = jest.fn().mockResolvedValue({ _data: { id: 'creative_3' } });
                (AdCreative as unknown as jest.Mock).mockImplementation(() => ({ get: mockGet }));

                await service.getAdCreative(mockAccessToken, 'creative_3');

                const fields: string[] = mockGet.mock.calls[0][0];
                const objectStorySpecField = fields.find(f => f.startsWith('object_story_spec'));
                expect(objectStorySpecField).toContain('child_attachments');
            });

            it('returns the raw creative data from the Graph API response', async () => {
                const mockCreativeData = {
                    id: 'creative_4',
                    object_story_spec: { link_data: { image_hash: 'abc123', link: 'https://example.com' } }
                };
                const mockGet = jest.fn().mockResolvedValue({ _data: mockCreativeData });
                (AdCreative as unknown as jest.Mock).mockImplementation(() => ({ get: mockGet }));

                const result = await service.getAdCreative(mockAccessToken, 'creative_4');

                expect(result).toEqual(mockCreativeData);
            });
        });
    });

    describe('Ad Operations', () => {
        it('should list ads with all non-deleted effective_status values', async () => {
            const mockAds = [{ _data: { id: 'ad_1', name: 'Ad 1', effective_status: 'ACTIVE' } }];
            const mockGetAds = jest.fn().mockResolvedValue(mockAds);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAds: mockGetAds,
            }));

            const result = await service.listAds(mockAdAccountId, mockAccessToken);

            expect(mockGetAds).toHaveBeenCalledWith(
                expect.arrayContaining(['effective_status']),
                expect.objectContaining({
                    effective_status: expect.arrayContaining(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED'])
                })
            );
            expect(result.ads).toEqual([{ id: 'ad_1', name: 'Ad 1', effective_status: 'ACTIVE' }]);
            // Unscoped, single page, nothing left behind (ENG-1476).
            expect(result.truncated).toBe(false);
            expect(result.scope).toEqual({});
        });

        it('should include CAMPAIGN_PAUSED and ADSET_PAUSED ads when listing', async () => {
            const mockAds = [
                { _data: { id: 'ad_1', name: 'Active Ad', effective_status: 'ACTIVE' } },
                { _data: { id: 'ad_2', name: 'Campaign Paused Ad', effective_status: 'CAMPAIGN_PAUSED' } },
                { _data: { id: 'ad_3', name: 'Adset Paused Ad', effective_status: 'ADSET_PAUSED' } },
            ];
            const mockGetAds = jest.fn().mockResolvedValue(mockAds);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAds: mockGetAds,
            }));

            const result = await service.listAds(mockAdAccountId, mockAccessToken);

            expect(result.ads).toHaveLength(3);
            expect(result.ads.map((a: any) => a.effective_status)).toEqual(
                expect.arrayContaining(['ACTIVE', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED'])
            );
        });

        /**
         * ENG-1476: this test previously asserted `params.adset_id` was sent — i.e. it PINNED the
         * defect. Meta silently ignores `adset_id` as a bare param on the /act_X/ads edge and
         * returns the whole account, so the filter looked applied and never was. Scoping now goes
         * through the ad set NODE (/{adset_id}/ads), where it cannot be ignored.
         */
        it('scopes to the ad set NODE, never a bare adset_id param', async () => {
            const mockAds = [{ _data: { id: 'ad_1', name: 'Ad 1', effective_status: 'PAUSED' } }];
            const adSetGetAds = jest.fn().mockResolvedValue(mockAds);
            const accountGetAds = jest.fn().mockResolvedValue([]);
            (AdSet as unknown as jest.Mock).mockImplementation(() => ({
                getAds: adSetGetAds,
                // The tenancy guard reads the node's owning account before listing through it:
                // an ad-set id is global and one Meta token can reach several ad accounts.
                get: jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } }),
            }));
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({ getAds: accountGetAds }));

            const result = await service.listAds(mockAdAccountId, mockAccessToken, 'adset_999');

            expect(AdSet).toHaveBeenCalledWith('adset_999');
            expect(adSetGetAds).toHaveBeenCalled();
            // The account edge must not be touched at all — that was the account-wide leak.
            expect(accountGetAds).not.toHaveBeenCalled();
            expect(adSetGetAds.mock.calls[0][1]).not.toHaveProperty('adset_id');
            expect(result.scope).toEqual({ adSetId: 'adset_999' });
        });

        it('should create an ad', async () => {
            const mockAdData = { id: 'ad_new', name: 'New Ad' };
            const mockCreateAd = jest.fn().mockResolvedValue({ _data: mockAdData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAd: mockCreateAd,
            }));

            const params = {
                name: 'New Ad',
                adset_id: 'adset_123',
                creative_id: 'creative_123',
                status: 'PAUSED',
            };

            const result = await service.createAd(mockAdAccountId, mockAccessToken, params);

            expect(mockCreateAd).toHaveBeenCalledWith([], expect.objectContaining({
                name: 'New Ad',
                adset_id: 'adset_123',
                creative: expect.objectContaining({ creative_id: 'creative_123' }),
            }));
            expect(result).toEqual(mockAdData);
        });

        it('should update an ad', async () => {
            const mockUpdate = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (Ad as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                update: mockUpdate,
            }));

            const adId = 'ad_123';
            const params = { name: 'Updated Ad Name' };

            const result = await service.updateAd(mockAccessToken, adId, params, mockAdAccountId);

            expect(Ad).toHaveBeenCalledWith(adId);
            expect(mockUpdate).toHaveBeenCalledWith([], params);
            expect(result).toEqual({ success: true });
        });

        it('should delete an ad', async () => {
            const mockDelete = jest.fn().mockResolvedValue({});
            const mockGet = jest.fn().mockResolvedValue({ _data: { account_id: mockAdAccountId } });
            (Ad as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
                delete: mockDelete,
            }));

            const adId = 'ad_123';

            const result = await service.deleteAd(mockAccessToken, adId, mockAdAccountId);

            expect(Ad).toHaveBeenCalledWith(adId);
            expect(mockDelete).toHaveBeenCalledWith([], {});
            expect(result).toEqual({ success: true });
        });
    });

    describe('Upload Operations', () => {
        it('should upload an image and unwrap Meta\'s filename-keyed images map', async () => {
            // Meta's /adimages endpoint returns the result keyed by the uploaded filename.
            const filename = 'test-image.jpg';
            const mockImageData = {
                images: {
                    [filename]: { hash: 'image_hash_123', url: 'https://scontent.example/img.jpg' },
                },
            };
            const mockCreateAdImage = jest.fn().mockResolvedValue({ _data: mockImageData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdImage: mockCreateAdImage,
            }));

            const fileBuffer = Buffer.from('test image data');

            const result = await service.uploadImage(mockAdAccountId, mockAccessToken, filename, fileBuffer);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(mockCreateAdImage).toHaveBeenCalledWith([], {
                filename: filename,
                bytes: fileBuffer.toString('base64'),
            });
            // The flat { hash, url } entry must be unwrapped from the images map.
            expect(result).toEqual({ hash: 'image_hash_123', url: 'https://scontent.example/img.jpg' });
        });

        it('should return distinct hashes for distinct images keyed by different filenames', async () => {
            const calls = [
                { filename: 'creative-A.png', hash: 'hash_A' },
                { filename: 'creative-B.png', hash: 'hash_B' },
            ];
            const mockCreateAdImage = jest.fn()
                .mockResolvedValueOnce({ _data: { images: { 'creative-A.png': { hash: 'hash_A' } } } })
                .mockResolvedValueOnce({ _data: { images: { 'creative-B.png': { hash: 'hash_B' } } } });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdImage: mockCreateAdImage,
            }));

            const buf = Buffer.from('x');
            const results = [];
            for (const c of calls) {
                results.push(await service.uploadImage(mockAdAccountId, mockAccessToken, c.filename, buf));
            }

            expect(results[0]).toEqual({ hash: 'hash_A' });
            expect(results[1]).toEqual({ hash: 'hash_B' });
        });

        it('should fall back to flat _data when no images map is present', async () => {
            const mockCreateAdImage = jest.fn().mockResolvedValue({ _data: { hash: 'flat_hash' } });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdImage: mockCreateAdImage,
            }));

            const result = await service.uploadImage(mockAdAccountId, mockAccessToken, 'f.jpg', Buffer.from('x'));

            expect(result).toEqual({ hash: 'flat_hash' });
        });

        it('should upload a video', async () => {
            const mockVideoData = { id: 'video_123' };
            const mockCreateAdVideo = jest.fn().mockResolvedValue({ _data: mockVideoData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createAdVideo: mockCreateAdVideo,
            }));

            const videoUrl = 'https://example.com/video.mp4';

            const result = await service.uploadVideo(mockAdAccountId, mockAccessToken, videoUrl);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(mockCreateAdVideo).toHaveBeenCalledWith([], {
                file_url: videoUrl,
            });
            expect(result).toEqual(mockVideoData);
        });
    });

    describe('Custom Audience Operations', () => {
        it('should list custom audiences', async () => {
            const mockAudiences = [
                { _data: { id: 'audience_1', name: 'Audience 1', subtype: 'CUSTOM' } },
                { _data: { id: 'audience_2', name: 'Audience 2', subtype: 'LOOKALIKE' } }
            ];
            const mockGetCustomAudiences = jest.fn().mockResolvedValue(mockAudiences);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getCustomAudiences: mockGetCustomAudiences,
            }));

            const result = await service.listCustomAudiences(mockAdAccountId, mockAccessToken);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            // ENG-1625: the old hard 50-record cap is gone — LIST now paginates like every
            // other list edge, using the same page-size limit.
            expect(mockGetCustomAudiences).toHaveBeenCalledWith(
                expect.arrayContaining(['id', 'name', 'description']),
                { limit: 100 }
            );
            expect(result.audiences).toEqual([
                { id: 'audience_1', name: 'Audience 1', subtype: 'CUSTOM' },
                { id: 'audience_2', name: 'Audience 2', subtype: 'LOOKALIKE' }
            ]);
            expect(result.truncated).toBe(false);
        });

        it('should create a custom audience with CUSTOM subtype', async () => {
            const mockAudienceData = { id: 'audience_new', name: 'My Custom Audience' };
            const mockCreateCustomAudience = jest.fn().mockResolvedValue({ _data: mockAudienceData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createCustomAudience: mockCreateCustomAudience,
            }));

            const params = {
                name: 'My Custom Audience',
                subtype: 'CUSTOM',
                description: 'Test audience',
                customer_file_source: 'USER_PROVIDED_ONLY',
            };

            const result = await service.createCustomAudience(mockAdAccountId, mockAccessToken, params);

            expect(mockCreateCustomAudience).toHaveBeenCalledWith(expect.arrayContaining(['id', 'name']), expect.objectContaining({
                name: 'My Custom Audience',
                subtype: 'CUSTOM',
                customer_file_source: 'USER_PROVIDED_ONLY',
            }));
            expect(result).toEqual(mockAudienceData);
        });

        // ENG-600 live-test finding: Meta's current (v25) create API rejects
        // lookalike_spec.origin entirely — "(#2654) ... No custom_audience ID
        // given for lookalike cluster" — even with a well-formed
        // {id, type: 'custom_audience'} entry. Per Meta's Lookalike Audiences
        // guide, the seed is supplied via a separate top-level
        // origin_audience_id param; lookalike_spec itself only carries
        // type/country/ratio (origin only ever appears in READ responses).
        it('translates lookalike_spec.origin into a top-level origin_audience_id (Meta v25 create shape)', async () => {
            const mockAudienceData = { id: 'audience_lookalike', name: 'Lookalike Audience' };
            const mockCreateCustomAudience = jest.fn().mockResolvedValue({ _data: mockAudienceData });
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                createCustomAudience: mockCreateCustomAudience,
            }));

            const params = {
                name: 'Lookalike Audience',
                subtype: 'LOOKALIKE',
                description: 'Lookalike test',
                lookalike_spec: {
                    ratio: 0.01,
                    origin: [{ id: 'source_audience_123', type: 'custom_audience' }],
                    country: 'US'
                },
            };

            const result = await service.createCustomAudience(mockAdAccountId, mockAccessToken, params);

            const [, calledParams] = mockCreateCustomAudience.mock.calls[0];
            expect(calledParams.origin_audience_id).toBe('source_audience_123');
            expect(calledParams.lookalike_spec.origin).toBeUndefined();
            expect(calledParams.lookalike_spec).toEqual(expect.objectContaining({
                type: 'similarity',
                ratio: 0.01,
                country: 'US',
            }));
            expect(result).toEqual(mockAudienceData);
        });

        describe('uploadCustomAudienceUsers', () => {
            it('sends a single request with no session object when the payload is <= 10,000 rows', async () => {
                const mockCreateUser = jest.fn().mockResolvedValue({ _data: { num_received: 2 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUser: mockCreateUser,
                }));

                const payload = [['hash1', 'hash2'], ['hash3', 'hash4']];
                const result = await service.uploadCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL', 'PHONE'], payload
                );

                expect(mockCreateUser).toHaveBeenCalledTimes(1);
                const [, calledParams] = mockCreateUser.mock.calls[0];
                expect(calledParams.payload.schema).toEqual(['EMAIL', 'PHONE']);
                expect(calledParams.payload.data).toEqual(payload);
                expect(calledParams.payload.session).toBeUndefined();
                expect(result).toEqual({ num_received: 2 });
            });

            // ENG-600 known gap, now fixed: Meta caps a single /users request at
            // 10,000 records ("If you have an upload with more than 10,000 users,
            // you need to split it into separate batches"). A payload above that
            // must be chunked into sequential requests sharing one session_id,
            // incrementing batch_seq from 1, with last_batch_flag only on the
            // final chunk — Meta's documented multi-batch upload protocol.
            it('chunks a payload over 10,000 rows into sequential session-batched requests', async () => {
                const mockCreateUser = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockResolvedValueOnce({ _data: { num_received: 500 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUser: mockCreateUser,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);
                await service.uploadCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                );

                expect(mockCreateUser).toHaveBeenCalledTimes(2);

                const [, firstParams] = mockCreateUser.mock.calls[0];
                expect(firstParams.payload.data).toHaveLength(10000);
                expect(firstParams.payload.session).toBeUndefined();
                expect(firstParams.session.batch_seq).toBe(1);
                expect(firstParams.session.last_batch_flag).toBe(false);
                expect(typeof firstParams.session.session_id).toBe('number');

                const [, secondParams] = mockCreateUser.mock.calls[1];
                expect(secondParams.payload.data).toHaveLength(500);
                expect(secondParams.payload.session).toBeUndefined();
                expect(secondParams.session.batch_seq).toBe(2);
                expect(secondParams.session.last_batch_flag).toBe(true);
                // Same session_id across all batches in the upload.
                expect(secondParams.session.session_id).toBe(firstParams.session.session_id);
            });

            it('surfaces a mid-upload batch failure (throws) without silently dropping it', async () => {
                const mockCreateUser = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockRejectedValueOnce(new Error('Batch 2 rejected'));
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUser: mockCreateUser,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);

                // handleError(error, context) throws (context is provided by every
                // caller in this service) rather than returning an error shape —
                // a batch failure partway through a chunked upload must propagate,
                // not be silently swallowed after already having sent batch 1.
                await expect(service.uploadCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                )).rejects.toThrow('Batch 2 rejected');

                expect(mockCreateUser).toHaveBeenCalledTimes(2);
            });
        });

        // ENG-600 Greptile finding: reusing an existing audience for a fresh
        // source upload never removed members no longer present in the new
        // source — a contact removed from a HubSpot list (or dropped from a
        // refreshed CSV) stayed in the Meta audience forever. deleteCustomAudienceUsers
        // is the removal counterpart to uploadCustomAudienceUsers, used by
        // agentModeService to sync stale members out before/after re-upload.
        describe('deleteCustomAudienceUsers', () => {
            it('sends a single request with no session object when the payload is <= 10,000 rows', async () => {
                const mockDeleteUsers = jest.fn().mockResolvedValue({ _data: { num_received: 2 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    deleteUsers: mockDeleteUsers,
                }));

                const payload = [['hash1', 'hash2'], ['hash3', 'hash4']];
                const result = await service.deleteCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL', 'PHONE'], payload
                );

                expect(mockDeleteUsers).toHaveBeenCalledTimes(1);
                // ENG-600 live-test finding: CustomAudience.deleteUsers takes a
                // SINGLE params argument (unlike createUser(fields, params)) —
                // asserting on mock.calls[0][0] (not [1]) locks in the call
                // shape that actually reaches Meta, since a two-argument call
                // silently drops the real params and Meta rejects it with
                // "(#100) Missing required parameter: payload".
                const [calledParams] = mockDeleteUsers.mock.calls[0];
                expect(calledParams.payload.schema).toEqual(['EMAIL', 'PHONE']);
                expect(calledParams.payload.data).toEqual(payload);
                expect(calledParams.payload.session).toBeUndefined();
                expect(result).toEqual({ num_received: 2 });
                expect(mockDeleteUsers.mock.calls[0]).toHaveLength(1);
            });

            it('chunks a payload over 10,000 rows into sequential session-batched requests', async () => {
                const mockDeleteUsers = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockResolvedValueOnce({ _data: { num_received: 500 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    deleteUsers: mockDeleteUsers,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);
                await service.deleteCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                );

                expect(mockDeleteUsers).toHaveBeenCalledTimes(2);
                const [firstParams] = mockDeleteUsers.mock.calls[0];
                expect(firstParams.payload.data).toHaveLength(10000);
                expect(firstParams.payload.session).toBeUndefined();
                expect(firstParams.session.batch_seq).toBe(1);
                expect(firstParams.session.last_batch_flag).toBe(false);

                const [secondParams] = mockDeleteUsers.mock.calls[1];
                expect(secondParams.payload.data).toHaveLength(500);
                expect(secondParams.payload.session).toBeUndefined();
                expect(secondParams.session.batch_seq).toBe(2);
                expect(secondParams.session.last_batch_flag).toBe(true);
                expect(secondParams.session.session_id).toBe(firstParams.session.session_id);
            });

            it('surfaces a mid-delete batch failure (throws) without silently dropping it', async () => {
                const mockDeleteUsers = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockRejectedValueOnce(new Error('Batch 2 rejected'));
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    deleteUsers: mockDeleteUsers,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);

                await expect(service.deleteCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                )).rejects.toThrow('Batch 2 rejected');

                expect(mockDeleteUsers).toHaveBeenCalledTimes(2);
            });
        });

        // ENG-600 Greptile finding: reusing an audience with no locally-saved
        // membership snapshot (first sync since this feature shipped, or an
        // audience that predates it / was created outside this flow) had no
        // way to know what stale members might already be in that Meta
        // audience, so add-only uploads could never remove them. Meta's
        // usersreplace edge atomically sets the exact membership in one
        // operation, eliminating the need for a diff baseline in that case.
        describe('replaceCustomAudienceUsers', () => {
            // Live-test finding against real Meta: like createUser/deleteUsers
            // multi-batch (ENG-1343), /usersreplace requires
            // `session` as a TOP-LEVEL param sibling to `payload`, always —
            // nesting it inside `payload` still produced "(#100) The
            // parameter session is required" against the real Graph API.
            it('sends a single request with a top-level single-batch session object when the payload is <= 10,000 rows', async () => {
                const mockCreateUsersReplace = jest.fn().mockResolvedValue({ _data: { num_received: 2 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUsersReplace: mockCreateUsersReplace,
                }));

                const payload = [['hash1', 'hash2'], ['hash3', 'hash4']];
                const result = await service.replaceCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL', 'PHONE'], payload
                );

                expect(mockCreateUsersReplace).toHaveBeenCalledTimes(1);
                const [, calledParams] = mockCreateUsersReplace.mock.calls[0];
                expect(calledParams.payload.schema).toEqual(['EMAIL', 'PHONE']);
                expect(calledParams.payload.data).toEqual(payload);
                expect(calledParams.payload.session).toBeUndefined();
                expect(calledParams.session).toEqual({
                    session_id: expect.any(Number),
                    batch_seq: 1,
                    last_batch_flag: true,
                    estimated_num_total: payload.length,
                });
                expect(result).toEqual({ num_received: 2 });
            });

            it('chunks a payload over 10,000 rows into sequential session-batched requests', async () => {
                const mockCreateUsersReplace = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockResolvedValueOnce({ _data: { num_received: 500 } });
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUsersReplace: mockCreateUsersReplace,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);
                await service.replaceCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                );

                expect(mockCreateUsersReplace).toHaveBeenCalledTimes(2);
                const [, firstParams] = mockCreateUsersReplace.mock.calls[0];
                expect(firstParams.payload.data).toHaveLength(10000);
                expect(firstParams.session.batch_seq).toBe(1);
                expect(firstParams.session.last_batch_flag).toBe(false);

                const [, secondParams] = mockCreateUsersReplace.mock.calls[1];
                expect(secondParams.payload.data).toHaveLength(500);
                expect(secondParams.payload.session).toBeUndefined();
                expect(secondParams.session.batch_seq).toBe(2);
                expect(secondParams.session.last_batch_flag).toBe(true);
                expect(secondParams.session.session_id).toBe(firstParams.session.session_id);
            });

            it('surfaces a mid-replace batch failure (throws) without silently dropping it', async () => {
                const mockCreateUsersReplace = jest.fn()
                    .mockResolvedValueOnce({ _data: { num_received: 10000 } })
                    .mockRejectedValueOnce(new Error('Batch 2 rejected'));
                (CustomAudience as unknown as jest.Mock).mockImplementation(() => ({
                    createUsersReplace: mockCreateUsersReplace,
                }));

                const payload = Array.from({ length: 10500 }, (_, i) => [`hash${i}`]);

                await expect(service.replaceCustomAudienceUsers(
                    mockAdAccountId, mockAccessToken, 'audience_123', ['EMAIL'], payload
                )).rejects.toThrow('Batch 2 rejected');

                expect(mockCreateUsersReplace).toHaveBeenCalledTimes(2);
            });
        });
    });

    describe('Targeting Operations', () => {
        it('should search targeting options', async () => {
            const mockResults = [
                { _data: { id: '123', name: 'Marketing', type: 'adinterest' } },
                { _data: { id: '456', name: 'Technology', type: 'adinterest' } }
            ];
            const mockGetTargetingSearch = jest.fn().mockResolvedValue(mockResults);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getTargetingSearch: mockGetTargetingSearch,
            }));

            const query = 'marketing';
            const type = 'adinterest';

            const result = await service.searchTargeting(mockAdAccountId, mockAccessToken, query, type);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(mockGetTargetingSearch).toHaveBeenCalledWith([], {
                q: query,
                type: type,
                limit_type: 'interests',
            });
            expect(result).toEqual([
                { id: '123', name: 'Marketing', type: 'adinterest' },
                { id: '456', name: 'Technology', type: 'adinterest' }
            ]);
        });

        it('should search targeting with class parameter for behaviors', async () => {
            const mockResults = [
                { _data: { id: '789', name: 'Frequent Travelers', type: 'behaviors' } }
            ];
            const mockGetTargetingSearch = jest.fn().mockResolvedValue(mockResults);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getTargetingSearch: mockGetTargetingSearch,
            }));

            const query = 'travel';
            const type = 'behaviors';

            const result = await service.searchTargeting(mockAdAccountId, mockAccessToken, query, type);

            expect(mockGetTargetingSearch).toHaveBeenCalledWith([], {
                q: query,
                type: type,
                class: type,
            });
            expect(result).toEqual([
                { id: '789', name: 'Frequent Travelers', type: 'behaviors' }
            ]);
        });

        // ENG-3937: like Meta, this fake reads only limit_type, and without it answers with a mix.
        it.each([
            ['adinterest', ['Travel', 'Air travel']],
            ['adbehavior', ['Frequent Travelers']],
            ['addemographics', ['Travel agent', 'Moved']],
        ])('%s gives only options of that category, in the order of Meta', async (type, names) => {
            const rows = [
                { name: 'Travel', type: 'interests' }, { name: 'Travel agent', type: 'work_positions' }, { name: 'Frequent Travelers', type: 'behaviors' },
                { name: 'Air travel', type: 'interests' }, { name: 'Moved', type: 'life_events' },
            ];
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getTargetingSearch: async (_fields: string[], params: any) =>
                    rows.filter((row) => !params.limit_type || row.type === params.limit_type).map((_data) => ({ _data })),
            }));

            const result: any = await service.searchTargeting(mockAdAccountId, mockAccessToken, 'travel', type);
            expect(result).toEqual(names.map((name) => rows.find((row) => row.name === name)));
        });

        describe('geolocation search routing', () => {
            let mockFetch: jest.SpyInstance;

            beforeEach(() => {
                mockFetch = jest.spyOn(global, 'fetch');
            });

            afterEach(() => {
                mockFetch.mockRestore();
            });

            it('should route adgeolocation searches to the /search endpoint, not targetingsearch', async () => {
                const mockGeoResults = [
                    { key: '2418779', name: 'Palo Alto', type: 'city', region: 'California', region_id: 3847, country_code: 'US' }
                ];
                mockFetch.mockResolvedValue({
                    ok: true,
                    json: jest.fn().mockResolvedValue({ data: mockGeoResults })
                });
                const mockGetTargetingSearch = jest.fn();
                (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                    getTargetingSearch: mockGetTargetingSearch,
                }));

                const result = await service.searchTargeting(mockAdAccountId, mockAccessToken, 'Palo Alto', 'adgeolocation');

                // Must NOT go through the interest-oriented targetingsearch edge
                expect(mockGetTargetingSearch).not.toHaveBeenCalled();
                // Must hit the top-level /search endpoint with the geo type
                expect(mockFetch).toHaveBeenCalledWith(
                    expect.stringMatching(/\/search\?type=adgeolocation/)
                );
                expect(mockFetch).toHaveBeenCalledWith(
                    expect.stringContaining('q=Palo%20Alto')
                );
                expect(result).toEqual(mockGeoResults);
            });

            it('should pass location_types through for adgeolocation searches', async () => {
                mockFetch.mockResolvedValue({
                    ok: true,
                    json: jest.fn().mockResolvedValue({ data: [] })
                });
                (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                    getTargetingSearch: jest.fn(),
                }));

                await service.searchTargeting(mockAdAccountId, mockAccessToken, 'San Jose', 'adgeolocation', ['city']);

                expect(mockFetch).toHaveBeenCalledWith(
                    expect.stringContaining(`location_types=${encodeURIComponent(JSON.stringify(['city']))}`)
                );
            });

            it('should throw when the /search endpoint returns an error for geolocation', async () => {
                mockFetch.mockResolvedValue({
                    ok: true,
                    json: jest.fn().mockResolvedValue({ error: { message: 'Invalid location_types' } })
                });
                (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                    getTargetingSearch: jest.fn(),
                }));

                await expect(
                    service.searchTargeting(mockAdAccountId, mockAccessToken, 'Nowhere', 'adgeolocation')
                ).rejects.toThrow('Invalid location_types');
            });
        });
    });

    describe('Insights Operations', () => {
        it('should get insights with default timeframe (7 days) and level (campaign)', async () => {
            const mockInsights = [
                { _data: { campaign_id: '123', impressions: 10000, clicks: 500, spend: 100 } }
            ];
            const mockGetInsights = jest.fn().mockResolvedValue(mockInsights);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getInsights: mockGetInsights,
            }));

            const params = { timeframe: '7d' };
            const result = await service.getInsights(mockAdAccountId, mockAccessToken, params);

            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
            expect(mockGetInsights).toHaveBeenCalledWith(
                expect.arrayContaining(['impressions', 'clicks', 'spend', 'campaign_id', 'campaign_name']),
                expect.objectContaining({
                    level: 'campaign',
                    time_range: expect.objectContaining({
                        since: expect.any(String),
                        until: expect.any(String),
                    }),
                })
            );
            expect(result).toEqual([
                { campaign_id: '123', impressions: 10000, clicks: 500, spend: 100 }
            ]);
        });

        it('should get insights with 30 days timeframe', async () => {
            const mockInsights = [
                { _data: { campaign_id: '456', impressions: 50000, clicks: 2500, spend: 500 } }
            ];
            const mockGetInsights = jest.fn().mockResolvedValue(mockInsights);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getInsights: mockGetInsights,
            }));

            const params = { timeframe: '30d' };
            await service.getInsights(mockAdAccountId, mockAccessToken, params);

            expect(mockGetInsights).toHaveBeenCalledWith(
                expect.any(Array),
                expect.objectContaining({
                    level: 'campaign',
                })
            );
        });

        it('should get insights at adset level', async () => {
            const mockInsights = [
                { _data: { adset_id: '789', campaign_id: '123', impressions: 5000 } }
            ];
            const mockGetInsights = jest.fn().mockResolvedValue(mockInsights);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getInsights: mockGetInsights,
            }));

            const params = { timeframe: '7d', level: 'adset' };
            const result = await service.getInsights(mockAdAccountId, mockAccessToken, params);

            expect(mockGetInsights).toHaveBeenCalledWith(
                expect.arrayContaining(['adset_id', 'adset_name', 'campaign_id', 'campaign_name']),
                expect.objectContaining({
                    level: 'adset',
                })
            );
            expect(result).toEqual([
                { adset_id: '789', campaign_id: '123', impressions: 5000 }
            ]);
        });

        it('should get insights at ad level', async () => {
            const mockInsights = [
                { _data: { ad_id: '999', adset_id: '789', campaign_id: '123', clicks: 100 } }
            ];
            const mockGetInsights = jest.fn().mockResolvedValue(mockInsights);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getInsights: mockGetInsights,
            }));

            const params = { timeframe: '14d', level: 'ad' };
            const result = await service.getInsights(mockAdAccountId, mockAccessToken, params);

            expect(mockGetInsights).toHaveBeenCalledWith(
                expect.arrayContaining(['ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name']),
                expect.objectContaining({
                    level: 'ad',
                })
            );
            expect(result).toEqual([
                { ad_id: '999', adset_id: '789', campaign_id: '123', clicks: 100 }
            ]);
        });
    });

    describe('Meta Account Operations', () => {
        it('should get ad accounts', async () => {
            const mockAdAccounts = [
                {
                    id: 'act_123',
                    name: 'Test Account',
                    account_id: '123',
                    currency: 'USD',
                    account_status: 1,
                }
            ];
            const mockGetAdAccounts = jest.fn().mockResolvedValue(mockAdAccounts);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAdAccounts: mockGetAdAccounts,
            }));

            const result = await service.getAdAccounts(mockAccessToken);

            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(User).toHaveBeenCalledWith('me');
            expect(mockGetAdAccounts).toHaveBeenCalledWith(
                expect.arrayContaining(['id', 'name', 'account_id', 'currency', 'account_status'])
            );
            expect(result).toEqual(mockAdAccounts);
        });

        it('must not request the owner or business fields (Meta silently omits non-owned ad accounts when owner is requested)', async () => {
            const mockGetAdAccounts = jest.fn().mockResolvedValue([]);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAdAccounts: mockGetAdAccounts,
            }));

            await service.getAdAccounts(mockAccessToken);

            const requestedFields = mockGetAdAccounts.mock.calls[0][0];
            expect(requestedFields).not.toContain('owner');
            expect(requestedFields).not.toContain('business');
        });

        it('should include ad accounts without a business object (Business Manager accounts)', async () => {
            const mockAdAccounts = [
                {
                    id: 'act_123',
                    name: 'Business Account',
                    account_id: '123',
                    currency: 'USD',
                    account_status: 1,
                    owner: 'user123',
                    business: { id: 'biz123', name: 'Test Business' }
                },
                {
                    id: 'act_456',
                    name: 'Business Manager Account',
                    account_id: '456',
                    currency: 'USD',
                    account_status: 1,
                    owner: 'user123',
                    business: null  // Business Manager accounts may have business: null
                }
            ];
            const mockGetAdAccounts = jest.fn().mockResolvedValue(mockAdAccounts);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAdAccounts: mockGetAdAccounts,
            }));

            const result = await service.getAdAccounts(mockAccessToken);

            // Both accounts should be included — business: null is valid for Business Manager accounts
            expect(result).toHaveLength(2);
            expect(result[0].account_id).toBe('123');
            expect(result[1].account_id).toBe('456');
        });

        it('should filter out entries without an account_id', async () => {
            const mockAdAccounts = [
                {
                    id: 'act_123',
                    name: 'Valid Account',
                    account_id: '123',
                    currency: 'USD',
                    account_status: 1,
                    owner: 'user123',
                    business: null
                },
                {
                    id: 'act_456',
                    name: 'Invalid Entry',
                    account_id: undefined,  // No account_id — should be excluded
                    currency: 'USD',
                    account_status: 1,
                    owner: 'user123',
                    business: null
                }
            ];
            const mockGetAdAccounts = jest.fn().mockResolvedValue(mockAdAccounts);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAdAccounts: mockGetAdAccounts,
            }));

            const result = await service.getAdAccounts(mockAccessToken);

            expect(result).toHaveLength(1);
            expect(result[0].account_id).toBe('123');
        });

        describe('getPages granular fallback (when /me/accounts is empty)', () => {
            // Meta quirk: tokens whose page access comes via Business Manager task
            // assignment (Facebook Login for Business) return [] from /me/accounts even
            // though debug_token granular_scopes lists the opted-in pages. The fallback
            // enumerates those page IDs and reads each page directly.
            const { getMetaCredentials } = require('../utils/secretsManager');
            const realFetch = global.fetch;

            afterEach(() => {
                global.fetch = realFetch;
            });

            const mockFetchByUrl = (routes: Array<[string, any]>) => {
                global.fetch = jest.fn().mockImplementation((url: string) => {
                    const match = routes.find(([frag]) => String(url).includes(frag));
                    return Promise.resolve({ json: () => Promise.resolve(match ? match[1] : {}) });
                }) as any;
            };

            it('returns pages from granular scopes when /me/accounts is empty', async () => {
                (User as unknown as jest.Mock).mockImplementation(() => ({
                    getAccounts: jest.fn().mockResolvedValue([]),
                }));
                (getMetaCredentials as jest.Mock).mockResolvedValue({
                    clientId: 'app_id', clientSecret: 'app_secret',
                    instagramClientId: 'x', instagramClientSecret: 'y',
                });
                mockFetchByUrl([
                    ['debug_token', { data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['p1', 'p2'] }] } }],
                    ['/p1?', { id: 'p1', name: 'Page One', access_token: 'p1_token', category: 'Brand' }],
                    ['/p2?', { id: 'p2', name: 'Page Two', access_token: 'p2_token', category: 'Agency' }],
                ]);

                const result = await service.getPages('user_token');

                expect(result).toHaveLength(2);
                expect(result[0]).toEqual(expect.objectContaining({ id: 'p1', name: 'Page One', access_token: 'p1_token', category: 'Brand' }));
                expect(result[1]).toEqual(expect.objectContaining({ id: 'p2', name: 'Page Two', access_token: 'p2_token', category: 'Agency' }));
            });

            it('skips pages that error during direct read', async () => {
                (User as unknown as jest.Mock).mockImplementation(() => ({
                    getAccounts: jest.fn().mockResolvedValue([]),
                }));
                (getMetaCredentials as jest.Mock).mockResolvedValue({
                    clientId: 'app_id', clientSecret: 'app_secret',
                    instagramClientId: 'x', instagramClientSecret: 'y',
                });
                mockFetchByUrl([
                    ['debug_token', { data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['p1', 'p2'] }] } }],
                    ['/p1?', { error: { message: 'missing permission', code: 100 } }],
                    ['/p2?', { id: 'p2', name: 'Page Two', access_token: 'p2_token', category: 'Agency' }],
                ]);

                const result = await service.getPages('user_token');

                expect(result).toHaveLength(1);
                expect(result[0].id).toBe('p2');
            });

            it('returns empty array when granular scopes have no page ids', async () => {
                (User as unknown as jest.Mock).mockImplementation(() => ({
                    getAccounts: jest.fn().mockResolvedValue([]),
                }));
                (getMetaCredentials as jest.Mock).mockResolvedValue({
                    clientId: 'app_id', clientSecret: 'app_secret',
                    instagramClientId: 'x', instagramClientSecret: 'y',
                });
                mockFetchByUrl([
                    ['debug_token', { data: { granular_scopes: [{ scope: 'ads_read' }] } }],
                ]);

                const result = await service.getPages('user_token');
                expect(result).toEqual([]);
            });

            it('returns empty array when credentials lookup fails (fallback is best-effort)', async () => {
                (User as unknown as jest.Mock).mockImplementation(() => ({
                    getAccounts: jest.fn().mockResolvedValue([]),
                }));
                (getMetaCredentials as jest.Mock).mockRejectedValue(new Error('no secret'));

                const result = await service.getPages('user_token');
                expect(result).toEqual([]);
            });

            it('does not invoke fallback when /me/accounts returns pages', async () => {
                (User as unknown as jest.Mock).mockImplementation(() => ({
                    getAccounts: jest.fn().mockResolvedValue([
                        { id: 'page_123', name: 'Direct Page', access_token: 't', category: 'Brand', tasks: [] }
                    ]),
                }));
                const fetchSpy = jest.fn();
                global.fetch = fetchSpy as any;

                const result = await service.getPages('user_token');

                expect(result).toHaveLength(1);
                expect(fetchSpy).not.toHaveBeenCalled();
            });
        });

        it('should get pages', async () => {
            const mockPages = [
                {
                    id: 'page_123',
                    _data: {
                        id: 'page_123',
                        name: 'Test Page',
                        access_token: 'page_token_123',
                        category: 'Business',
                        tasks: ['ADVERTISE', 'ANALYZE', 'CREATE_CONTENT']
                    }
                }
            ];
            const mockGetAccounts = jest.fn().mockResolvedValue(mockPages);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAccounts: mockGetAccounts,
            }));

            const result = await service.getPages(mockAccessToken);

            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(User).toHaveBeenCalledWith('me');
            expect(mockGetAccounts).toHaveBeenCalledWith(
                expect.arrayContaining(['id', 'name', 'access_token', 'category', 'tasks']),
                expect.objectContaining({ limit: expect.any(Number) })
            );
            expect(result).toHaveLength(1);
            expect(result[0]).toEqual({
                id: 'page_123',
                name: 'Test Page',
                access_token: 'page_token_123',
                category: 'Business',
                tasks: ['ADVERTISE', 'ANALYZE', 'CREATE_CONTENT']
            });
        });

        it('should verify valid token', async () => {
            const mockGet = jest.fn().mockResolvedValue({ _data: { id: 'user123' } });
            (User as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
            }));

            const result = await service.verifyToken(mockAccessToken);

            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(User).toHaveBeenCalledWith('me');
            expect(mockGet).toHaveBeenCalledWith(['id']);
            expect(result).toEqual({ valid: true });
        });

        it('should return invalid for expired token', async () => {
            const mockGet = jest.fn().mockRejectedValue({
                response: {
                    status: 401
                }
            });
            (User as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
            }));

            const result = await service.verifyToken(mockAccessToken);

            expect(result).toEqual({ valid: false, error: 'Token expired or revoked' });
        });

        it('should return invalid for revoked permissions', async () => {
            const mockGet = jest.fn().mockRejectedValue({
                response: {
                    status: 403
                }
            });
            (User as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
            }));

            const result = await service.verifyToken(mockAccessToken);

            expect(result).toEqual({ valid: false, error: 'Token permissions revoked' });
        });

        it('should get user profile', async () => {
            const mockUserData = {
                id: 'user123',
                name: 'Test User',
                email: 'test@example.com'
            };
            const mockGet = jest.fn().mockResolvedValue(mockUserData);
            (User as unknown as jest.Mock).mockImplementation(() => ({
                get: mockGet,
            }));

            const result = await service.getUserProfile(mockAccessToken);

            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(User).toHaveBeenCalledWith('me');
            expect(mockGet).toHaveBeenCalledWith(['id', 'name', 'email']);
            expect(result).toEqual({
                id: 'user123',
                name: 'Test User',
                email: 'test@example.com'
            });
        });
    });

    describe('Pixel & Dataset Operations', () => {
        // getDatasetEventStats still uses dynamic import of fetchWithRetry, so it alone is
        // mocked at global fetch level. listPixels (ENG-1625) now goes through the SDK's
        // AdAccount.getAdsPixels Cursor, like every other list edge in this file.
        let mockFetch: jest.SpyInstance;

        beforeEach(() => {
            mockFetch = jest.spyOn(global, 'fetch');
        });

        afterEach(() => {
            mockFetch.mockRestore();
        });

        it('should list pixels for an ad account', async () => {
            const mockPixels = [{ _data: { id: 'pixel_1', name: 'Pixel 1' } }];
            const mockGetAdsPixels = jest.fn().mockResolvedValue(mockPixels);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdsPixels: mockGetAdsPixels,
            }));

            const result = await service.listPixels(mockAdAccountId, mockAccessToken);
            expect(result.pixels).toEqual([{ id: 'pixel_1', name: 'Pixel 1' }]);
            expect(result.truncated).toBe(false);
            expect(AdAccount).toHaveBeenCalledWith(`act_${mockAdAccountId}`);
        });

        // ENG-399: `last_fired_time` is what tells a user whether a pixel is actually
        // firing — the discovery step this tool exists to serve.
        it('should request last_fired_time when listing pixels', async () => {
            const mockGetAdsPixels = jest.fn().mockResolvedValue([]);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdsPixels: mockGetAdsPixels,
            }));

            await service.listPixels(mockAdAccountId, mockAccessToken);
            expect(mockGetAdsPixels.mock.calls[0][0]).toEqual(
                expect.arrayContaining(['last_fired_time'])
            );
        });

        // NOTE: the former 'should list datasets for a pixel' test was deleted with
        // `listDatasets` itself (ENG-399). It asserted the request URL contained
        // `pixel_1/datasets` — an edge Graph v25 removed — so it pinned the bug in place
        // and passed for months while the feature was broken in production.

        it('should get dataset event stats', async () => {
            const mockStats = {
                id: 'ds_1',
                name: 'My Dataset',
                event_stats: [{ event: 'Purchase', emq_score: 8.0 }]
            };
            mockFetch.mockResolvedValue({
                ok: true,
                json: jest.fn().mockResolvedValue(mockStats)
            });

            const result = await service.getDatasetEventStats('ds_1', mockAccessToken);
            expect(result).toEqual(mockStats);
            expect(mockFetch).toHaveBeenCalledWith(
                expect.stringContaining('ds_1?fields=id,name,event_stats')
            );
        });

        it('checks OAuth health from /me/accounts and /me/permissions', async () => {
            mockFetch
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({
                        data: [{ id: 'page_1' }, { id: 'page_2' }],
                    })
                } as any)
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({
                        data: [
                            { permission: 'ads_read', status: 'granted' },
                            { permission: 'pages_read_engagement', status: 'declined' },
                            { permission: 'public_profile', status: 'declined' },
                        ],
                    })
                } as any);

            const result = await service.checkOAuthConnectionHealth(
                mockAccessToken,
                ['ads_read', 'pages_read_engagement']
            );

            expect(result.pageCount).toBe(2);
            expect(result.pageIds).toEqual(['page_1', 'page_2']);
            expect(result.grantedPermissions).toEqual(['ads_read']);
            expect(result.declinedRequiredPermissions).toEqual(['pages_read_engagement']);
            expect(result.pagesError).toBeUndefined();
        });

        it('falls back to granular-scope Pages when /me/accounts is empty (Business Manager Pages)', async () => {
            const fallback = jest.spyOn(service as any, 'getPagesFromGranularScopes')
                .mockResolvedValue({ pages: [{ id: '1499619153225877', name: 'TeroAI' }], incomplete: false });
            mockFetch
                .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] })
                } as any);

            const result = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);

            expect(fallback).toHaveBeenCalledWith(mockAccessToken, { strict: true, capGranularPages: true });
            expect(result.pageCount).toBe(1);
            expect(result.pageIds).toEqual(['1499619153225877']);
            expect(result.pagesError).toBeUndefined();
            fallback.mockRestore();
        });

        describe('real granular fallback (strict)', () => {
            beforeEach(() => {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                (require('../utils/secretsManager').getMetaCredentials as jest.Mock)
                    .mockResolvedValue({ clientId: 'app', clientSecret: 'secret' });
            });
            it('returns the Page from debug_token target_ids', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['1499619153225877'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '1499619153225877', name: 'TeroAI' }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pageIds).toEqual(['1499619153225877']);
                expect(r.pagesError).toBeUndefined();
            });

            it('sets pagesError when debug_token errors (not confirmed zero)', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ error: { message: 'Invalid OAuth access token' } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toMatch(/debug_token failed/);
                expect(r.pageCount).toBe(0);
            });

            it('keeps readable Pages when one of two Page reads fails (no pagesError)', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['111', '222'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '111', name: 'A' }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ error: { message: 'no access' } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toBeUndefined();
                expect(r.pageIds).toEqual(['111']);
                expect(r.pagesIncomplete).toBe(true);
            });

            it('one Page read + one Page timeout -> keeps the read Page, flags the list incomplete', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['111', '222'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '111', name: 'A' }) } as any)
                    .mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toBeUndefined();
                expect(r.pageIds).toEqual(['111']);
                expect(r.pageCount).toBe(1);
                expect(r.pagesIncomplete).toBe(true);
            });

            it('every granted Page read -> list is not flagged incomplete', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['111'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '111', name: 'A' }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesIncomplete).toBeUndefined();
            });

            it('sets pagesError when every granted Page read fails', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['222'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ error: { message: 'no access' } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toMatch(/no granted Page could be read/);
                expect(r.pageIds).toEqual([]);
            });

            it('accepts numeric target_ids (Meta docs type them as integers)', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: [1499619153225877] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '1499619153225877', name: 'TeroAI' }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pageIds).toEqual(['1499619153225877']);
                expect(String(mockFetch.mock.calls[2][0])).toContain('/1499619153225877?');
            });

            it('connect check refuses to treat a >50 Page list as complete', async () => {
                const ids = Array.from({ length: 51 }, (_, n) => String(n + 1));
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ids }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toMatch(/> 50/);
            });

            it('getPageAccess without the connect cap returns all 51 granted Pages (sweep path)', async () => {
                const ids = Array.from({ length: 51 }, (_, n) => String(n + 1));
                mockFetch.mockImplementation(async (url: any) => {
                    const u = String(url);
                    if (u.includes('/me/accounts')) return { json: async () => ({ data: [] }) } as any;
                    if (u.includes('/debug_token')) return { json: async () => ({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ids }] } }) } as any;
                    const id = u.split('graph.facebook.com/v25.0/')[1].split('?')[0];
                    return { json: async () => ({ id, name: 'P' + id }) } as any;
                });
                const sweep = await service.getPageAccess(mockAccessToken);
                expect(sweep.pagesError).toBeUndefined();
                expect(sweep.pageIds).toHaveLength(51);
                const connect = await service.getPageAccess(mockAccessToken, { capGranularPages: true });
                expect(connect.pagesError).toMatch(/> 50/);
            });

            it('ENG-3244 getGrantedPages: no 50-Page cap, reads up to maxReads, never returns Page tokens', async () => {
                const ids = Array.from({ length: 60 }, (_, n) => String(n + 1));
                mockFetch.mockImplementation(async (url: any) => {
                    const u = String(url);
                    if (u.includes('/debug_token')) return { json: async () => ({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ids }] } }) } as any;
                    const id = u.split('graph.facebook.com/v25.0/')[1].split('?')[0];
                    return { json: async () => ({ id, name: 'P' + id, access_token: 'PAGE_TOKEN_' + id }) } as any;
                });
                const r = await service.getGrantedPages(mockAccessToken, { maxReads: 55 });
                expect(r.total).toBe(60);
                expect(r.pages).toHaveLength(55);
                expect(r.incomplete).toBe(false);
                expect(JSON.stringify(r)).not.toContain('PAGE_TOKEN');
            });

            it('ENG-3244 getGrantedPages throws when debug_token fails (never a confirmed zero)', async () => {
                mockFetch.mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ error: { message: 'Invalid OAuth access token' } }) } as any);
                await expect(service.getGrantedPages(mockAccessToken)).rejects.toThrow(/Invalid OAuth/);
            });

            it('getPages (sweep) never truncates the granular list', async () => {
                const ids = Array.from({ length: 51 }, (_, n) => String(n + 1));
                mockFetch.mockImplementation(async (url: any) => {
                    const u = String(url);
                    if (u.includes('/debug_token')) return { json: async () => ({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ids }] } }) } as any;
                    const id = u.split('graph.facebook.com/v25.0/')[1].split('?')[0];
                    return { json: async () => ({ id, name: 'P' + id }) } as any;
                });
                const { pages } = await (service as any).getPagesFromGranularScopes(mockAccessToken);
                expect(pages).toHaveLength(51);
            });

            it('sets pagesError when a fetch throws (e.g. timeout)', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toMatch(/timeout/);
            });

            it('missing target_ids keeps prior behaviour: confirmed zero, no pagesError', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list' }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toBeUndefined();
                expect(r.pageCount).toBe(0);
            });

            it('passes an abort signal (timeout) to fallback fetches', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [{ scope: 'pages_show_list', target_ids: ['1'] }] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ id: '1', name: 'P' }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(mockFetch.mock.calls[1][1]?.signal).toBeDefined();
                expect(mockFetch.mock.calls[2][1]?.signal).toBeDefined();
            });

            it('passes an abort signal to /me/accounts and /me/permissions (PR #4320 follow-up)', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ id: 'p1' }] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any);
                await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(String(mockFetch.mock.calls[0][0])).toContain('/me/accounts');
                expect(mockFetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
                expect(String(mockFetch.mock.calls[1][0])).toContain('/me/permissions');
                expect(mockFetch.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
            });

            it('getGrantedScopes bounds debug_token with an abort signal and returns undefined on timeout', async () => {
                mockFetch.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
                await expect(service.getGrantedScopes(mockAccessToken)).resolves.toBeUndefined();
                expect(String(mockFetch.mock.calls[0][0])).toContain('/debug_token');
                expect(mockFetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
            });

            it('classifyAdsRefusalTier bounds /me/permissions with an abort signal', async () => {
                mockFetch.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
                await expect(service.classifyAdsRefusalTier(mockAccessToken)).resolves.toBe('unknown');
                expect(mockFetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
            });

            it('getPageAccess reports a failed lookup as pagesError, never a confirmed zero', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ error: { message: 'Invalid OAuth access token' } }) } as any);
                const r = await service.getPageAccess(mockAccessToken);
                expect(r.pageIds).toEqual([]);
                expect(r.pagesError).toMatch(/debug_token failed/);
            });

            it('confirms zero only when no pages_show_list grant exists', async () => {
                mockFetch
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [] }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: { granular_scopes: [] } }) } as any)
                    .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ data: [{ permission: 'pages_show_list', status: 'granted' }] }) } as any);
                const r = await service.checkOAuthConnectionHealth(mockAccessToken, ['pages_show_list']);
                expect(r.pagesError).toBeUndefined();
                expect(r.pageCount).toBe(0);
            });
        });

        it('keeps /me/accounts pagination errors distinct from confirmed zero Pages', async () => {
            mockFetch
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({
                        data: [{ id: 'page_1' }],
                        paging: { next: 'https://graph.facebook.com/next', cursors: { after: 'cursor_1' } },
                    })
                } as any)
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({ error: { message: 'cursor failed' } })
                } as any)
                .mockResolvedValueOnce({
                    json: jest.fn().mockResolvedValue({ data: [] })
                } as any);

            const result = await service.checkOAuthConnectionHealth(mockAccessToken, ['ads_read']);

            expect(result.pageCount).toBe(0);
            expect(result.pageIds).toEqual([]);
            expect(result.pagesError).toContain('cursor failed');
            expect(result.declinedRequiredPermissions).toEqual([]);
        });

        it('should handle API errors in listPixels', async () => {
            const mockGetAdsPixels = jest.fn().mockRejectedValue(new Error('Permission denied'));
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdsPixels: mockGetAdsPixels,
            }));

            await expect(service.listPixels(mockAdAccountId, mockAccessToken)).rejects.toThrow('Permission denied');
        });

        it('should return empty array when no pixel data', async () => {
            const mockGetAdsPixels = jest.fn().mockResolvedValue([]);
            (AdAccount as unknown as jest.Mock).mockImplementation(() => ({
                getAdsPixels: mockGetAdsPixels,
            }));

            const result = await service.listPixels(mockAdAccountId, mockAccessToken);
            expect(result.pixels).toEqual([]);
        });
    });

    describe('getPageInstagramActor', () => {
        it('returns the instagram_business_account id linked to the page', async () => {
            const mockCall = jest.fn().mockResolvedValue({
                _data: { instagram_business_account: { id: '17841469032554858' } }
            });
            (FacebookAdsApi.init as jest.Mock).mockReturnValue({ call: mockCall });

            const result = await service.getPageInstagramActor(mockAccessToken, '383736054827460');

            expect(result).toBe('17841469032554858');
            expect(mockCall).toHaveBeenCalledWith('GET', ['383736054827460'], expect.objectContaining({
                fields: expect.stringContaining('instagram_business_account')
            }));
        });

        it('falls back to connected_instagram_account when no business account', async () => {
            const mockCall = jest.fn().mockResolvedValue({
                _data: { connected_instagram_account: { id: '999' } }
            });
            (FacebookAdsApi.init as jest.Mock).mockReturnValue({ call: mockCall });

            const result = await service.getPageInstagramActor(mockAccessToken, 'page_1');
            expect(result).toBe('999');
        });

        it('falls back to the matching Page access token when the user token has no linked Instagram actor', async () => {
            const mockUserTokenCall = jest.fn().mockResolvedValue({ _data: {} });
            const mockPageTokenCall = jest.fn().mockResolvedValue({
                _data: { instagram_business_account: { id: '17841469032554858' } }
            });
            (FacebookAdsApi.init as jest.Mock).mockImplementation((token: string) => ({
                call: token === 'page_token_123' ? mockPageTokenCall : mockUserTokenCall,
            }));
            (User as unknown as jest.Mock).mockImplementation(() => ({
                getAccounts: jest.fn().mockResolvedValue([
                    {
                        id: 'page_1',
                        _data: {
                            id: 'page_1',
                            name: 'Test Page',
                            access_token: 'page_token_123',
                        }
                    }
                ]),
            }));

            const result = await service.getPageInstagramActor(mockAccessToken, 'page_1');

            expect(result).toBe('17841469032554858');
            expect(FacebookAdsApi.init).toHaveBeenCalledWith(mockAccessToken);
            expect(FacebookAdsApi.init).toHaveBeenCalledWith('page_token_123');
            expect(mockPageTokenCall).toHaveBeenCalledWith('GET', ['page_1'], expect.objectContaining({
                fields: expect.stringContaining('instagram_business_account')
            }));
        });

        it('returns null when the page has no linked Instagram account', async () => {
            const mockCall = jest.fn().mockResolvedValue({ _data: {} });
            (FacebookAdsApi.init as jest.Mock).mockReturnValue({ call: mockCall });

            const result = await service.getPageInstagramActor(mockAccessToken, 'page_1');
            expect(result).toBeNull();
        });

        it('returns null (non-fatal) when the Graph call throws', async () => {
            const mockCall = jest.fn().mockRejectedValue(new Error('boom'));
            (FacebookAdsApi.init as jest.Mock).mockReturnValue({ call: mockCall });

            const result = await service.getPageInstagramActor(mockAccessToken, 'page_1');
            expect(result).toBeNull();
        });
    });

    describe('placementTokenTargetsInstagram', () => {
        it('is true for IG-serving tokens and false for FB-only tokens', () => {
            expect(MetaService.placementTokenTargetsInstagram('reels')).toBe(true);
            expect(MetaService.placementTokenTargetsInstagram('story')).toBe(true);
            expect(MetaService.placementTokenTargetsInstagram('instagram_reels')).toBe(true);
            expect(MetaService.placementTokenTargetsInstagram('facebook_reels')).toBe(false);
            expect(MetaService.placementTokenTargetsInstagram('facebook_feed')).toBe(false);
            expect(MetaService.placementTokenTargetsInstagram('unknown')).toBe(false);
        });
    });
});
