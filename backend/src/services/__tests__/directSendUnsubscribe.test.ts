import { unsubscribeForDirectSend } from '../directSendUnsubscribe';
import { verifyUnsubscribeSignature } from '../../utils/unsubscribeUrl';

const lead = (over: Record<string, unknown> = {}) => ({ listId: 'list_1', leadId: 'lead_1', email: 'pat@clinic.example', createdAt: '2026-12-10T00:00:00Z', ...over });
const deps = (rows: any[]) => ({ leadRows: jest.fn().mockResolvedValue(rows), customerFrontendUrl: 'https://app.example', backendUrl: 'https://api.example' });

describe('unsubscribeForDirectSend (ENG-3401)', () => {
  it('an HTML send to exactly one lead gets a signed unsubscribe link for THAT lead and a one-click header', async () => {
    const d = deps([lead()]);
    const r = await unsubscribeForDirectSend({ userIds: ['u1', 'owner'], to: 'Pat <pat@clinic.example>', body: '<p>Hi Pat</p>', isHtml: true }, d);
    expect(d.leadRows).toHaveBeenCalledWith(['u1', 'owner'], 'pat@clinic.example');
    const href = /href="([^"]+)"/.exec(r.body)?.[1] ?? '';
    expect(href.startsWith('https://app.example/crm-unsubscribe?')).toBe(true);
    const q = new URL(href).searchParams;
    expect(q.get('listId')).toBe('list_1');
    expect(q.get('leadId')).toBe('lead_1');
    expect(verifyUnsubscribeSignature({ listId: 'list_1', leadId: 'lead_1', email: 'pat@clinic.example', sig: q.get('sig') ?? '' })).toBe(true);
    expect(r.headers?.['List-Unsubscribe']).toMatch(/^<https:\/\/api\.example\/api\/crm\/public\/lists\/list_1\/leads\/lead_1/);
    expect(r.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('a plain-text send gets the link as a last line', async () => {
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi Pat\n\n', isHtml: false }, deps([lead()]));
    expect(r.body).toMatch(/^Hi Pat\n\n--\nUnsubscribe: https:\/\/app\.example\/crm-unsubscribe\?/);
  });

  it("an apostrophe address is one recipient (o'brien@ gets its link)", async () => {
    const d = deps([lead({ email: "o'brien@clinic.example" })]);
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: "o'brien@clinic.example", body: 'Hi' }, d);
    expect(d.leadRows).toHaveBeenCalledWith(['u1'], "o'brien@clinic.example");
    expect(r.headers?.['List-Unsubscribe']).toBeTruthy();
  });

  it("o'neil@ and neil@ are two people: no link at all (one link must name one person)", async () => {
    const d = deps([lead()]);
    expect(await unsubscribeForDirectSend({ userIds: ['u1'], to: "o'neil@acme.example, neil@acme.example", body: 'Hi' }, d)).toEqual({ body: 'Hi' });
    expect(d.leadRows).not.toHaveBeenCalled();
  });

  it("the agent's own links are never rewritten, even when their text mentions unsubscribe; the footer is added", async () => {
    const body = '<p>Read <a href="https://blog.example/why">why patients unsubscribe</a></p>';
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body, isHtml: true }, deps([lead()]));
    expect(r.body).toContain('href="https://blog.example/why"');
    expect(r.body).toMatch(/Unsubscribe<\/a> from future emails/);
  });

  it('a placeholder is replaced (HTML or text) and no second link is added', async () => {
    const t = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi\nOpt out: {{unsubscribeUrl}}' }, deps([lead()]));
    expect(t.body).not.toContain('{{unsubscribeUrl}}');
    expect(t.body.match(/crm-unsubscribe\?/g)?.length).toBe(1);
    const h = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: '<a href="{{unsubscribe_url}}">Stop</a>', isHtml: true }, deps([lead()]));
    expect(h.body).not.toContain('{{unsubscribe_url}}');
    expect(h.body).not.toContain('from future emails');
  });

  it('a huge run of spaces in a text body does not stall the server', async () => {
    const started = Date.now();
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: `Hi${' '.repeat(300000)}Pat \n ` }, deps([lead()]));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.body).toMatch(/Pat\n\n--\nUnsubscribe: /);
  });

  it('is_html is read like the providers read it (any truthy value is HTML)', async () => {
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: '<p>Hi</p>', isHtml: 'true' }, deps([lead()]));
    expect(r.body).toContain('from future emails</div>');
  });

  it('an empty environment URL falls back to the real site (no relative link)', async () => {
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi' }, { leadRows: jest.fn().mockResolvedValue([lead()]), customerFrontendUrl: '', backendUrl: '' });
    expect(r.body).toMatch(/Unsubscribe: https:\/\//);
    expect(r.headers?.['List-Unsubscribe']).toMatch(/^<https:\/\//);
  });

  it.each([
    ['a cc', { to: 'pat@clinic.example', cc: 'boss@clinic.example' }],
    ['a bcc', { to: 'pat@clinic.example', bcc: 'me@ours.example' }],
    ['two recipients', { to: 'pat@clinic.example, lee@clinic.example' }],
    ['no recipient', { to: '' }],
  ])('a send with %s is unchanged (one link must name one person)', async (_why, addr) => {
    const d = deps([lead()]);
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], body: 'Hi', ...addr }, d);
    expect(r).toEqual({ body: 'Hi' });
    expect(d.leadRows).not.toHaveBeenCalled();
  });

  it('a recipient who is not a lead of ours is unchanged (a colleague, a customer\'s own correspondence)', async () => {
    expect(await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi' }, deps([]))).toEqual({ body: 'Hi' });
  });

  it('with the address in several of our lists, the newest row is named', async () => {
    const r = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: '<p>x</p>', isHtml: true }, deps([lead(), lead({ listId: 'list_2', leadId: 'lead_2', createdAt: '2026-12-16T00:00:00Z' })]));
    expect(r.body).toContain('leadId=lead_2');
  });

  it('a lookup failure propagates (the caller refuses the send)', async () => {
    await expect(unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'x' }, { leadRows: jest.fn().mockRejectedValue(new Error('dynamo')) })).rejects.toThrow('dynamo');
  });
});
