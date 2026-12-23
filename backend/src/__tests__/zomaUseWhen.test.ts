/**
 * Every tool the Zoma MCP server advertises leads with a plain-language "Use when the user …"
 * sentence so Claude / ChatGPT pick it from the user's own words, and the existing technical text
 * (PREVIEW / confirm / preview_token / read-only wording) follows unchanged.
 */
process.env.ZOMA_GOOGLE_ENABLED = 'true';
process.env.ZOMA_X_ADS_ENABLED = 'true';
process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toolkitManifest, zomaMcpInstructions } = require('../routes/metaToolkit');
import { ZOMA_USE_WHEN, withUseWhen, zomaUseWhen } from '../mcp/zomaUseWhen';
import { ZOMA_UNAVAILABLE_TOOLS } from '../mcp/zomaUnavailableTools';

// Claude Code cuts an MCP tool description at 4,096 characters by default (CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH).
const MCP_CLIENT_DESCRIPTION_CUT = 4096;

describe('Zoma "Use when…" tool descriptions', () => {
  const tools: any[] = toolkitManifest(true);

  it('every advertised tool has a lead-in, and every lead-in belongs to an advertised tool', () => {
    const names = tools.map((t) => t.name);
    expect(names.filter((n) => !ZOMA_USE_WHEN[n])).toEqual([]);
    // ENG-3226: tools hidden until Meta grants access keep their lead-in, ready for when they come back.
    expect(Object.keys(ZOMA_USE_WHEN).filter((n) => !names.includes(n) && !ZOMA_UNAVAILABLE_TOOLS.has(n))).toEqual([]);
  });

  it('each description is the lead-in followed by the original text, under the client cut', () => {
    for (const t of tools) {
      const prefix = `Use when the user ${zomaUseWhen(t.name)}. `;
      expect(t.description.startsWith(prefix)).toBe(true);
      expect(t.description.length - prefix.length).toBeGreaterThan(0);
      expect(t.description.length).toBeLessThan(MCP_CLIENT_DESCRIPTION_CUT);
      expect(t.description.indexOf('Use when the user ', 1)).toBe(-1); // applied once, never doubled
    }
  });

  it('keeps the write-safety wording on write tools', () => {
    const desc = (n: string) => tools.find((t) => t.name === n).description;
    for (const n of ['meta_ads_write', 'meta_ads_delete', 'google_ads_write', 'google_ads_remove', 'x_ads_write', 'linkedin_ads_write']) {
      expect(desc(n)).toContain('preview_token');
      expect(desc(n)).toContain('confirm=true');
    }
    expect(desc('meta_account_health')).toContain('Read-only');
  });

  it('withUseWhen leaves unknown tools and the rest of the definition untouched', () => {
    const schema = { type: 'object', properties: {} };
    const [known, unknown] = withUseWhen([
      { name: 'zoma_usage', description: 'X.', inputSchema: schema },
      { name: 'not_a_zoma_tool', description: 'Y.' },
    ]);
    expect(known).toEqual({ name: 'zoma_usage', description: `Use when the user ${ZOMA_USE_WHEN.zoma_usage}. X.`, inputSchema: schema });
    expect(unknown).toEqual({ name: 'not_a_zoma_tool', description: 'Y.' });
  });

  it('ENG-3231: x_ads_write mentions uploading media / making an ad post only while ZOMA_X_ADS_MEDIA_ENABLED is on', () => {
    const saved = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    const media = /upload|image|video|ad post/i;
    try {
      delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
      const off = withUseWhen([{ name: 'x_ads_write', description: 'X.' }])[0].description!;
      expect(off).toMatch(/^Use when the user wants to create, pause or turn on X \(Twitter\) ad campaigns/);
      expect(off).not.toMatch(media);
      expect(zomaUseWhen('x_ads_write', { ZOMA_X_ADS_MEDIA_ENABLED: 'false' })).not.toMatch(media);

      process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true';
      const on = withUseWhen([{ name: 'x_ads_write', description: 'X.' }])[0].description!;
      expect(on).toContain('upload an image or video and make an X ad post from it');
      // Other tools are unaffected by the flag.
      expect(zomaUseWhen('x_ads_read')).toBe(ZOMA_USE_WHEN.x_ads_read);
    } finally {
      if (saved === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED; else process.env.ZOMA_X_ADS_MEDIA_ENABLED = saved;
    }
  });

  // Claude / ChatGPT directory review: server instructions describe what Zoma does; they carry no broad
  // "use Zoma whenever…" trigger and no scripted greeting.
  it('the server instructions describe Zoma plainly, with no broad trigger or scripted greeting', () => {
    for (const text of [zomaMcpInstructions(true, true), zomaMcpInstructions(false, false), zomaMcpInstructions(true, true, true)]) {
      expect(text).not.toMatch(/whenever/i);
      expect(text).not.toMatch(/greet the user/i);
      expect(text).not.toContain('Hey, welcome to Zoma.');
      expect(text).toContain('zoma_status shows the connection and setup state');
    }
    expect(zomaMcpInstructions(true, true)).toContain("the user's Meta (Facebook and Instagram) and Google and LinkedIn ads");
    expect(zomaMcpInstructions(false, false)).toContain("the user's Meta (Facebook and Instagram) ads");
  });
});
