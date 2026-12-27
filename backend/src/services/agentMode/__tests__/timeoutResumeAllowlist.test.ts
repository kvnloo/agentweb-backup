/**
 * ENG-3394: the shipped owner allowlist is a reviewed code change, so pin it exactly. A typo, an
 * accidental addition or a removed id must fail here and be reviewed, never slip in unnoticed.
 */
import {
  TIMEOUT_RESUME_OWNER_ALLOWLIST,
  hasTimeoutResumeAllowlist,
  isTimeoutResumeAllowlisted,
} from '../timeoutResume';

const SHIPPED_OWNERS = [
  '810bedd0-18a6-44c6-8941-03581d165c11', // designated production test account
  'f958eb3e-4e82-4227-8aa8-634476498a62', // xCures owner
  '9ffb0909-90e8-4277-860b-679d2202fed4', // xCures primary org owner
];

describe('shipped timeout-resume owner allowlist', () => {
  it('lists exactly the reviewed owners', () => {
    expect([...TIMEOUT_RESUME_OWNER_ALLOWLIST].sort()).toEqual([...SHIPPED_OWNERS].sort());
    expect(hasTimeoutResumeAllowlist()).toBe(true);
  });

  it('every listed id is a well-formed user id', () => {
    for (const id of TIMEOUT_RESUME_OWNER_ALLOWLIST) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
  });

  it.each(SHIPPED_OWNERS)('owner %s is allowlisted', (id) => {
    expect(isTimeoutResumeAllowlisted(id)).toBe(true);
  });

  it.each([
    ['an unknown user id', '00000000-0000-4000-8000-000000000000'],
    ['the xCures org id (an org is not an owner)', '3583d005-434b-449f-901d-1b250452d19d'],
    ['an xCures admin who has not hit the limit', '6da86780-6e84-4da1-b85d-0d94b3acf092'],
    ['an xCures member who has not hit the limit', '7173e485-e9fd-4e06-bb57-955648309a72'],
    ['an empty id', ''],
    ['no id', undefined],
    ['a null id', null],
  ])('%s is not allowlisted', (_label, id) => {
    expect(isTimeoutResumeAllowlisted(id as string | null | undefined)).toBe(false);
  });
});
