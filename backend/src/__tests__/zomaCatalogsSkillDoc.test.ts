/** The product catalogs section of the served agent guide: there by default, gone with the ZOMA_META_CATALOGS kill switch. */
import fs from 'fs';
import path from 'path';
import { toolkitManifest, zomaSkillDoc } from '../routes/metaToolkit';

const read = (name: string) => fs.readFileSync(path.join(__dirname, '../../docs', name), 'utf-8');
const doc = read('meta-toolkit-skill.md');
const env = process.env.ZOMA_META_CATALOGS;
afterEach(() => { if (env === undefined) delete process.env.ZOMA_META_CATALOGS; else process.env.ZOMA_META_CATALOGS = env; });

describe('product catalogs in the agent guide', () => {
  it('is served by default, without its markers', () => {
    delete process.env.ZOMA_META_CATALOGS;
    const served = zomaSkillDoc(doc);
    expect(served).toContain('## Product catalogs (Meta)');
    expect(served).toContain('`1299` means 12.99');
    expect(served).toContain('coming soon to ChatGPT and the Claude app');
    expect(served).not.toContain('zoma-catalogs');
  });

  it('is left out while the kill switch is off, and nothing else goes with it', () => {
    process.env.ZOMA_META_CATALOGS = 'off';
    const served = zomaSkillDoc(doc);
    expect(served).not.toMatch(/Product catalogs|zoma-catalogs|meta_list_catalogs/);
    expect(served).toContain('## Custom audiences');
    expect(served).toContain('## Creatives: upload your own images and videos');
  });

  it('names only catalog tools that exist, and says how their prices differ from budgets in the short guide too', () => {
    const section = /<!-- zoma-catalogs:start -->([\s\S]*?)<!-- zoma-catalogs:end -->/.exec(doc)![1];
    const listed = new Set((toolkitManifest(true, true, true) as any[]).map((t) => t.name));
    const named = [...section.matchAll(/`(meta_[a-z_]+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((name) => !listed.has(name))).toEqual([]);
    expect(read('zoma-agent-skill.md')).toContain('multiplied by 100 in every currency (1299 means 12.99, and ¥490 is 49000)');
  });
});
