/** ENG-3761: a dynamic text tag in a responsive search ad counts as the text Google shows, not as the letters of the tag. */
import { executeGoogleToolkitWrite, validateGoogleWriteShape, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';

const CID = '1234567890';
const AD_GROUP = `customers/${CID}/adGroups/66`;
const AD = `customers/${CID}/adGroupAds/66~901`;
const create = {
  customer_id: CID, entity_type: 'AD', action: 'CREATE', ad_group_resource_name: AD_GROUP,
  headlines: ['One', 'Two', 'Three'], descriptions: ['First description.', 'Second description.'], final_url: 'https://example.com',
};
const withHeadline = (h: string) => validateGoogleWriteShape({ ...create, headlines: [h, 'Two', 'Three'] }, 'USD');
const withDescription = (d: string) => validateGoogleWriteShape({ ...create, descriptions: [d, 'Second description.'] }, 'USD');

describe('ENG-3761 dynamic text in responsive search ads', () => {
  it.each([
    ['keyword insertion', 'Buy {KeyWord:Dark Chocolate Bars}'],
    ['keyword insertion, other capitals', 'Buy {KEYWord:Dark Chocolate Bars}'],
    ["Google's location example", 'Free Shipping in {LOCATION(City):Your City}'],
    ['a location without a level', 'Free Shipping in {LOCATION:Your City}'],
    ["Google's countdown example", 'Offer Ends: {COUNTDOWN(2027-01-31 23:59:59,5)}'],
    ['a countdown in the viewer\'s time zone', 'Offer Ends: {GLOBAL_COUNTDOWN(2027-01-31 23:59:59, 5)}'],
    ['a customizer', 'Shoes from {CUSTOMIZER.StartingPrice:$49}'],
    ['two tags', '{KeyWord:Shoes} in {LOCATION(City):Your City}'],
    ['a default of exactly 30 characters', `{KeyWord:${'x'.repeat(30)}}`],
  ])('accepts %s and sends it unchanged', (_label, headline) => {
    expect(withHeadline(headline).dispatchArgs.headlines).toEqual([headline, 'Two', 'Three']);
  });

  it.each([
    ['a default that is too long', `{KeyWord:${'x'.repeat(31)}}`, 31],
    ['text and default together', `Buy the best {KeyWord:${'x'.repeat(20)}}`, 33],
    ['a double-width default', `{KeyWord:${'中'.repeat(16)}}`, 32],
    ['a countdown that leaves no room', `${'x'.repeat(23)}{COUNTDOWN(2027-01-31 23:59:59,5)}`, 31],
  ])('refuses %s with the counted length', (_label, headline, counted) => {
    expect(() => withHeadline(headline)).toThrow(`(${counted}).`);
  });

  it.each([
    ['a tag Google does not have', 'Buy {Product:Dark Chocolate Bars}'],
    ['a tag without a default', 'Buy {KeyWord:} dark chocolate bars'],
    ['the old countdown form', '{=COUNTDOWN("2027/01/31 23:59:59","en-US",5)}'],
    ['a tag that is not closed', 'Buy {KeyWord:Dark Chocolate Bars'],
  ])('counts %s letter by letter', (_label, headline) => {
    expect(() => withHeadline(headline)).toThrow(`(${headline.length}).`);
  });

  it('counts descriptions the same way', () => {
    const text = 'x'.repeat(84);
    expect(() => withDescription(`${text} {KeyWord:shoes}`)).not.toThrow();
    expect(() => withDescription(`${text} {KeyWord:sandals}`)).toThrow('(92).');
  });

  it('leaves Performance Max text as it was', () => {
    const asset = (id: number) => `customers/${CID}/assets/${id}`;
    const group = {
      customer_id: CID, entity_type: 'ASSET_GROUP', action: 'CREATE', name: 'Group', campaign_resource_name: `customers/${CID}/campaigns/5`, final_url: 'https://example.com',
      headlines: ['Buy {KeyWord:Dark Chocolate Bars}', 'Two', 'Three'], long_headlines: ['Long'], descriptions: ['First.', 'Second.'],
      square_image_assets: [asset(1)], landscape_image_assets: [asset(2)],
    };
    expect(() => validateGoogleWriteShape(group, 'USD')).toThrow('(33).');
  });

  it('AD UPDATE: the preview shows the tag, and Google gets it unchanged', async () => {
    const headlines = ['Buy {KeyWord:Dark Chocolate Bars}', 'Two', 'Three'];
    const ad = { resourceName: AD, status: 'PAUSED', type: 'RESPONSIVE_SEARCH_AD', finalUrls: ['https://example.com'], headlines: ['A', 'B', 'C'], descriptions: ['D', 'E'] };
    const dispatch = jest.fn(async (_user: string, args: any) => { ad.headlines = args.headlines; return { success: true }; });
    const deps: GoogleToolkitWriteDeps = {
      assertReady: async () => undefined, read: async (_u, _c, kind) => (kind === 'ad' ? { ...ad } : null), dispatch,
      spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => 0, consumedTokens: new Map() as any, youtubeRulesOn: () => false,
    };
    const args = { customer_id: CID, entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, headlines };
    const preview: any = await executeGoogleToolkitWrite('u1', args, 'USD', deps);
    expect(preview.preview).toContain('"Buy {KeyWord:Dark Chocolate Bars}"');
    const result: any = await executeGoogleToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, 'USD', deps);
    expect(dispatch.mock.calls[0][1].headlines).toEqual(headlines);
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });
});
