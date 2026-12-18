import fs from 'fs';
import path from 'path';
import { zomaSkillDoc } from '../routes/metaToolkit';

const doc = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');

describe('skill.md X Ads section', () => {
  it('is served when X Ads is enabled, without markers', () => {
    const out = zomaSkillDoc(doc, true, true, true, true);
    expect(out).toContain('## X Ads (when enabled for the account)');
    expect(out).toContain('x_ads_write');
    expect(out).not.toContain('zoma-x:');
  });
  it('documents MEDIA UPLOAD and AD_POST CREATE feeding PROMOTED_TWEET CREATE (ENG-3231, media flag on)', () => {
    const out = zomaSkillDoc(doc, true, true, true, true, false, false, true);
    expect(out).not.toContain('zoma-x-media:');
    expect(out).toContain('`MEDIA UPLOAD`');
    expect(out).toContain('`AD_POST CREATE`');
    expect(out).toMatch(/post_id. from .AD_POST CREATE/);
    expect(out).toContain('zoma_prepare_upload');
  });
  it('leaves MEDIA UPLOAD / AD_POST out while ZOMA_X_ADS_MEDIA_ENABLED is off (rest of X stays)', () => {
    const out = zomaSkillDoc(doc, true, true, true, true, false, false, false);
    expect(out).toContain('## X Ads (when enabled for the account)');
    expect(out).toContain('`PROMOTED_TWEET CREATE`');
    expect(out).not.toContain('`MEDIA UPLOAD`');
    expect(out).not.toContain('AD_POST');
    expect(out).not.toContain('zoma-x-media:');
  });
  it('is removed when X Ads is disabled', () => {
    const out = zomaSkillDoc(doc, true, true, true, false);
    expect(out).not.toContain('## X Ads');
    expect(out).not.toContain('x_ads_read');
    expect(out).toContain('## Usage');
  });
});
