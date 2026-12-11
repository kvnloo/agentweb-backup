import { evaluateRemyCsmAction, RemyCsmPilotConfig } from '../services/remyCsmActionPolicy';

const config: RemyCsmPilotConfig = {
  tenantId: 't1',
  pilotEnabled: true,
  pilotChannelIds: ['C_PILOT'],
  postApprovalGranted: true,
};
const req = (over: Partial<{ tenantId: string; channelId: string; actionClass: string }> = {}) => ({
  tenantId: 't1',
  channelId: 'C_PILOT',
  actionClass: 'weekly_digest',
  ...over,
});

describe('ENG-3318 evaluateRemyCsmAction', () => {
  it.each(['status_check_in', 'weekly_digest', 'follow_up_reminder'])(
    'allows %s in a pilot channel post-approval',
    (actionClass) => {
      expect(evaluateRemyCsmAction(config, req({ actionClass }))).toEqual({
        allowed: true,
        requiresApproval: false,
        reason: `proactive_allowed:${actionClass}`,
      });
    },
  );

  it('fails closed for a non-pilot channel', () => {
    const d = evaluateRemyCsmAction(config, req({ channelId: 'C_OTHER' }));
    expect(d).toMatchObject({ allowed: false, requiresApproval: true, reason: 'channel_not_in_pilot' });
  });

  it('requires approval before post-approval is granted', () => {
    const d = evaluateRemyCsmAction({ ...config, postApprovalGranted: false }, req());
    expect(d).toMatchObject({ allowed: false, requiresApproval: true });
  });

  it('denies an unapproved action class', () => {
    const d = evaluateRemyCsmAction(config, req({ actionClass: 'send_contract' }));
    expect(d).toMatchObject({ allowed: false, requiresApproval: true });
  });

  it.each(['destructive', 'billing_change', 'external_spend', 'refund'])(
    'always denies %s, even post-approval in a pilot channel',
    (actionClass) => {
      const d = evaluateRemyCsmAction(config, req({ actionClass }));
      expect(d).toMatchObject({ allowed: false, requiresApproval: false });
    },
  );

  it('fails closed on missing config, tenant mismatch, disabled pilot, narrowed classes', () => {
    expect(evaluateRemyCsmAction(null, req()).allowed).toBe(false);
    expect(evaluateRemyCsmAction(config, req({ tenantId: 't2' })).reason).toBe('tenant_mismatch');
    expect(evaluateRemyCsmAction({ ...config, pilotEnabled: false }, req()).reason).toBe('pilot_disabled');
    expect(
      evaluateRemyCsmAction({ ...config, enabledActionClasses: ['status_check_in'] }, req()).allowed,
    ).toBe(false);
  });
});
