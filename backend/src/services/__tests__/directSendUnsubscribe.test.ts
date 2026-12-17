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
