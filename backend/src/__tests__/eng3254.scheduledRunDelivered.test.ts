import { isScheduledRunDelivered } from '../utils/scheduledRunDelivered';

describe('ENG-3254 isScheduledRunDelivered', () => {
  const capped = { success: false, terminationReason: 'iteration_limit' as const, functionCallMisses: [], keywordMisses: [] };

  it('treats a step-capped run with no misses as delivered', () => {
    expect(isScheduledRunDelivered(capped)).toBe(true);
  });
  it('fails a step-capped run that missed a required function', () => {
    expect(isScheduledRunDelivered({ ...capped, functionCallMisses: ['update_lead_status'] })).toBe(false);
  });
  it('fails a step-capped run that missed a keyword', () => {
    expect(isScheduledRunDelivered({ ...capped, keywordMisses: ['summary'] })).toBe(false);
  });
  it('fails a step-capped run when miss lists are absent', () => {
    expect(isScheduledRunDelivered({ success: false, terminationReason: 'iteration_limit' })).toBe(false);
  });
  it('never delivers a session_limit pause', () => {
    expect(isScheduledRunDelivered({ ...capped, terminationReason: 'session_limit' })).toBe(false);
  });
  it('fails a non-capped unsuccessful run', () => {
    expect(isScheduledRunDelivered({ success: false, functionCallMisses: [], keywordMisses: [] })).toBe(false);
  });
  it('keeps the ENG-635 deferred and LinkedIn invite guards', () => {
    expect(isScheduledRunDelivered({ ...capped, deferredUnresolved: true })).toBe(false);
    expect(isScheduledRunDelivered(capped, { linkedInInviteSendRequirementMissed: true })).toBe(false);
    expect(isScheduledRunDelivered({ success: true, deferredUnresolved: true })).toBe(false);
  });
  it('delivers a normal successful run', () => {
    expect(isScheduledRunDelivered({ success: true })).toBe(true);
  });
});
