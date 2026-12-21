/**
 * ENG-3330 (child of ENG-2883): ad creation / submission status accuracy, mock-only.
 *  1. Full success vs partial creation vs total failure are distinguished.
 *  2. Any non-2xx / platform-rejected stage yields a failure message naming the stage,
 *     never a success confirmation.
 */
import { classifyLaunch, LAUNCH_STAGES, type LaunchStage, type LaunchStageResult } from '../zomaLaunchStatus';

const ok = (stage: LaunchStage): LaunchStageResult => ({ stage, httpStatus: 200, id: `${stage}_1` });
const allOk = () => LAUNCH_STAGES.map(ok);
const SUCCESS = /success/i;

describe('ENG-3330 launch status accuracy', () => {
  it('full success only when every stage is 2xx with an id', () => {
    const s = classifyLaunch(allOk());
    expect(s.outcome).toBe('success');
    expect(s.failedStage).toBeUndefined();
    expect(s.message).toMatch(SUCCESS);
    expect(s.createdIds.ad).toBe('ad_1');
  });

  it('submit stage may succeed without an id', () => {
    const r = allOk();
    r[4] = { stage: 'submit', httpStatus: 202 };
    expect(classifyLaunch(r).outcome).toBe('success');
  });

  it('campaign created but ad set failed is partial, names ad set, lists created ids', () => {
    const r = allOk().slice(0, 1);
    r.push({ stage: 'ad_set', httpStatus: 400, error: 'Invalid targeting' });
    const s = classifyLaunch(r);
    expect(s.outcome).toBe('partial');
    expect(s.failedStage).toBe('ad_set');
    expect(s.createdIds).toEqual({ campaign: 'campaign_1' });
    expect(s.message).toContain('ad set');
    expect(s.message).toContain('campaign_1');
    expect(s.message).not.toMatch(SUCCESS);
  });

  it('first-stage failure is total failure', () => {
    const s = classifyLaunch([{ stage: 'campaign', httpStatus: 500 }]);
    expect(s.outcome).toBe('failure');
    expect(s.failedStage).toBe('campaign');
    expect(s.createdIds).toEqual({});
    expect(s.message).toContain('HTTP 500');
  });

  describe.each(LAUNCH_STAGES.map((s, i) => [s, i] as const))('failure at %s', (stage, i) => {
    const cases: Array<[string, LaunchStageResult]> = [
      ['4xx', { stage, httpStatus: 403, id: 'x' }],
      ['5xx', { stage, httpStatus: 503, id: 'x' }],
      ['3xx', { stage, httpStatus: 302, id: 'x' }],
      ['platform rejected in 200', { stage, httpStatus: 200, id: 'x', rejected: true, error: 'Policy violation' }],
      ['error body in 200', { stage, httpStatus: 200, id: 'x', error: 'OAuthException' }],
      ['missing status', { stage, id: 'x' }],
    ];
    it.each(cases)('%s never reports success and names the stage', (_n, bad) => {
      const r = allOk();
      r[i] = bad;
      const s = classifyLaunch(r);
      expect(s.outcome).toBe(i === 0 ? 'failure' : 'partial');
      expect(s.failedStage).toBe(stage);
      expect(s.message).not.toMatch(SUCCESS);
      expect(s.message).toContain('not live');
    });
  });

  it('missing stage (no response) fails at that stage', () => {
    const r = allOk().filter((x) => x.stage !== 'ad');
    const s = classifyLaunch(r);
    expect(s.failedStage).toBe('ad');
    expect(s.message).toContain('no response');
  });

  it('created stage without id fails', () => {
    const r = allOk();
    r[3] = { stage: 'ad', httpStatus: 200, id: '' };
    expect(classifyLaunch(r).failedStage).toBe('ad');
  });

  it.each([[undefined], [null], [[]], ['x'], [[{ stage: 'bogus', httpStatus: 200 }]], [[null]]])(
    'malformed input %p fails closed without throwing',
    (input) => {
      const s = classifyLaunch(input);
      expect(s.outcome).toBe('failure');
      expect(s.message).not.toMatch(SUCCESS);
    },
  );
});
