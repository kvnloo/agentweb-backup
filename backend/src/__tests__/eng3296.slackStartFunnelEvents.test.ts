import {
  buildSlackStartFunnelEvent,
  buildSlackStartDailyLine,
  emitSlackStartFunnel,
  toNormalizedEvent,
  SLACK_START_FUNNEL_STEPS,
  type SlackStartFunnelEvent,
} from '../services/slackStartFunnelEvents';

const submittedAt = new Date('2026-12-09T10:00:00Z');

describe('ENG-3296 slack-start funnel events', () => {
  it('defines exactly the seven acceptance-criteria steps', () => {
    expect([...SLACK_START_FUNNEL_STEPS]).toEqual([
      'slack_start_submitted',
      'slack_start_wizard_completed',
      'slack_start_channel_created',
      'slack_start_invite_sent',
      'slack_start_invite_blocked',
      'slack_start_invite_accepted',
      'slack_start_first_agent_reply',
    ]);
  });

  it('carries product=agentsuite, org id and time since submitted', () => {
    const e = buildSlackStartFunnelEvent({
      step: 'slack_start_invite_sent', orgId: 'org-1', submittedAt, now: new Date('2026-12-09T10:05:00Z'),
    });
    expect(e).toEqual({
      eventType: 'slack_start_invite_sent', product: 'agentsuite', orgId: 'org-1',
      ts: new Date('2026-12-09T10:05:00Z'), msSinceSubmitted: 300000,
    });
    const n = toNormalizedEvent(e);
    expect(n.eventType).toBe('slack_start_invite_sent');
    expect(n.subjectId).toBe('org-1');
    expect(n.dimensions).toEqual({ product: 'agentsuite', orgId: 'org-1', msSinceSubmitted: '300000' });
  });

  it('submitted has zero elapsed; negative clock skew clamps to 0', () => {
    expect(buildSlackStartFunnelEvent({ step: 'slack_start_submitted', orgId: 'o', submittedAt, now: new Date('2026-12-09T11:00:00Z') }).msSinceSubmitted).toBe(0);
    expect(buildSlackStartFunnelEvent({ step: 'slack_start_channel_created', orgId: 'o', submittedAt, now: new Date('2026-12-09T09:00:00Z') }).msSinceSubmitted).toBe(0);
  });

  it('rejects empty org and unknown steps', () => {
    expect(() => buildSlackStartFunnelEvent({ step: 'slack_start_submitted', orgId: ' ', submittedAt })).toThrow(/orgId/);
    expect(() => buildSlackStartFunnelEvent({ step: 'nope' as never, orgId: 'o', submittedAt })).toThrow(/unknown/);
  });

  it('emit writes a loop-events item and swallows write errors', async () => {
    const put = jest.fn().mockResolvedValue(undefined);
    const ok = await emitSlackStartFunnel({ step: 'slack_start_submitted', orgId: 'o', submittedAt }, { put });
    expect(ok?.eventType).toBe('slack_start_submitted');
    expect(put).toHaveBeenCalledTimes(1);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = await emitSlackStartFunnel(
      { step: 'slack_start_submitted', orgId: 'o', submittedAt },
      { put: jest.fn().mockRejectedValue(new Error('ddb down')) },
    );
    expect(failed).toBeNull();
    warn.mockRestore();
  });

  it('daily line counts distinct orgs per step and medians first reply', () => {
    const ev = (eventType: SlackStartFunnelEvent['eventType'], orgId: string, ms = 0): SlackStartFunnelEvent =>
      ({ eventType, orgId, product: 'agentsuite', ts: submittedAt, msSinceSubmitted: ms });
    const line = buildSlackStartDailyLine([
      ev('slack_start_submitted', 'a'), ev('slack_start_submitted', 'b'), ev('slack_start_submitted', 'c'),
      ev('slack_start_submitted', 'a'),
      ev('slack_start_invite_blocked', 'c'),
      ev('slack_start_first_agent_reply', 'a', 10 * 60000),
      ev('slack_start_first_agent_reply', 'a', 50 * 60000),
      ev('slack_start_first_agent_reply', 'b', 90 * 60000),
    ], '2026-12-09');
    expect(line).toBe(
      'AgentSuite slack-start 2026-12-09: submitted 3 · wizard 0 · channel 0 · invited 0 · blocked 1 · accepted 0 · first_reply 2 · median to first reply 50m',
    );
  });

  it('daily line with no replies reports n/a', () => {
    expect(buildSlackStartDailyLine([], '2026-12-09')).toMatch(/submitted 0 .* median to first reply n\/a$/);
  });
});
