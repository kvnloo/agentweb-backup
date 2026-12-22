interface Notes {
  date: string;
  participants: string[];
  decisions: string[];
  tasks: { title: string; owner?: string; overdue?: boolean }[];
  clientBlocker?: boolean;
  csmRequested?: boolean;
}

const escapeText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Caller supplies the trusted pilot binding separately from the requested destination. */
export function composePilotPost(pilot: string, channel: string, notes: Notes) {
  if (!/^[CG][A-Z0-9]+$/.test(pilot) || channel !== pilot) {
    return { error: 'channel_not_allowed' } as const;
  }
  const lines = [escapeText(`${notes.date} — ${notes.participants.join(', ')}`),
    ...notes.decisions.map(item => `• ${escapeText(item)}`)];
  let escalate = notes.clientBlocker || notes.csmRequested;
  for (const task of notes.tasks) {
    const owner = task.owner && /^[UW][A-Z0-9]+$/.test(task.owner) ? task.owner : undefined;
    if (!owner) escalate = true;
    const label = owner ? `<@${owner}>` : '(unowned)';
    lines.push(`• ${task.overdue ? 'Overdue: ' : ''}${escapeText(task.title)} ${label}`);
  }
  const tag = '<@U0C64TPKL6Q>';
  if (escalate && !lines.some(line => line.includes(tag))) lines.push(tag);
  return { channel, text: lines.join('\n') };
}
