import fs from 'fs';
import path from 'path';
import { zomaSkillDoc } from '../routes/metaToolkit';

const doc = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');
const head = (s: string) => s.split('\n').slice(0, 3).join('\n');

describe('agent guide title names the enabled platforms (pick-rate fix 7)', () => {
  it('Meta only when Google and X are off', () => {
    expect(head(zomaSkillDoc(doc, false, false, false, false))).toMatch(/^# Zoma — Meta ads tools for your agent/);
  });
  it('Meta, Google and X when both are on, and the Search campaign walkthrough is served', () => {
    const out = zomaSkillDoc(doc, true, false, false, true);
    expect(head(out)).toMatch(/^# Zoma — Meta, Google and X ads tools for your agent/);
    expect(head(out)).toContain('the Meta Marketing API, the Google Ads API or the X Ads API');
    expect(out).toContain('**Search campaign, end to end:**');
  });
  it('Meta, Google, LinkedIn and X when all are on (LinkedIn live in prod 2026-12-16)', () => {
    const out = head(zomaSkillDoc(doc, true, true, true, true));
    expect(out).toMatch(/^# Zoma — Meta, Google, LinkedIn and X ads tools for your agent/);
    expect(out).toContain('the Meta Marketing API, the Google Ads API, the LinkedIn Marketing API or the X Ads API');
  });
  it('Meta and LinkedIn when only LinkedIn is on', () => {
    expect(head(zomaSkillDoc(doc, false, true, false, false))).toMatch(/^# Zoma — Meta and LinkedIn ads tools/);
  });
  it('Meta and Google when only Google is on', () => {
    expect(head(zomaSkillDoc(doc, true, false, false, false))).toMatch(/^# Zoma — Meta and Google ads tools/);
  });
});
