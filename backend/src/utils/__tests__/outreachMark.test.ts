import { isOutreachMark, outreachMark } from '../outreachMark';

describe('outreachMark', () => {
  const before = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'test-secret'; });
  afterAll(() => { if (before === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = before; });

  it('is accepted only for the user it was made for, once, and unchanged', () => {
    const mark = outreachMark('u1');
    expect(isOutreachMark([mark], 'u1')).toBe(true);
    for (const values of [[], [''], [mark, mark], [`${mark}0`], [mark.slice(1)], [mark.toUpperCase()], [`x${mark}`], [outreachMark('u2')], ['0'.repeat(64)], ['0'.repeat(1_000_000)]]) expect(isOutreachMark(values, 'u1')).toBe(false);
    expect(isOutreachMark([mark], 'u2')).toBe(false);
    expect(isOutreachMark([outreachMark('')], '')).toBe(false);
  });
});
