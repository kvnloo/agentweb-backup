import { composePilotPost as compose } from '../services/remyPilotPost';

const notes = { date: 'Friday', participants: ['Sam'], decisions: ['Go <!channel>'], tasks: [] };
test('escapes notes and omits escalation', () => {
  expect(compose('C1', 'C1', notes)).toEqual({ channel: 'C1', text: 'Friday — Sam\n• Go &lt;!channel&gt;' });
});
test('rejects other channels', () => {
  expect(compose('C1', 'C2', notes)).toEqual({ error: 'channel_not_allowed' });
});
test('nudges overdue owners and escalates unowned work once', () => {
  const tasks = [{ title: 'Ship', owner: 'U123', overdue: true }, { title: 'Plan' }];
  const { text } = compose('C1', 'C1', { ...notes, tasks });
  expect(text).toContain('Ship <@U123>');
  expect(text).toContain('Plan (unowned)');
  expect(text?.split('<@U0C64TPKL6Q>')).toHaveLength(2);
});
