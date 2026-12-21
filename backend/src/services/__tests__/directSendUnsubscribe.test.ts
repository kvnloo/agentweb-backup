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

describe('the company mailing address in single sends to a lead (CAN-SPAM)', () => {
  const { outreachFooterForLead, withLinkAndAddress } = require('../directSendUnsubscribe');
  const ADDRESS = 'Acme <HQ>\n1 Main St';

  it('unsubscribeForDirectSend without an address is exactly as before (HTML, text, placeholder)', async () => {
    const html = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: '<html><body><p>Hi</p></body></html>', isHtml: true }, deps([lead()]));
    expect(html.body).toMatch(/^<html><body><p>Hi<\/p><div style="text-align:center;margin-top:40px;[^"]*"><a href="https:\/\/app\.example\/crm-unsubscribe\?[^"]+" style="color:#999;">Unsubscribe<\/a> from future emails<\/div><\/body><\/html>$/);
    const text = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi', isHtml: false, mailingAddress: null }, deps([lead()]));
    expect(text.body).toMatch(/^Hi\n\n--\nUnsubscribe: https:\/\/app\.example\/crm-unsubscribe\?\S+\n$/);
    const placeholder = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Bye {{unsubscribeUrl}}' }, deps([lead()]));
    expect(placeholder.body).toMatch(/^Bye https:\/\/app\.example\/crm-unsubscribe\?\S+$/);
  });

  it('with an address: HTML footer first line (escaped), text block above "Unsubscribe:", placeholder body followed by it', async () => {
    const html = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: '<p>Hi</p>', isHtml: true, mailingAddress: ADDRESS }, deps([lead()]));
    expect(html.body).toContain('Acme &lt;HQ&gt;<br>1 Main St');
    expect(html.body.indexOf('Acme &lt;HQ&gt;')).toBeLessThan(html.body.indexOf('>Unsubscribe</a>'));
    const text = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Hi', mailingAddress: ADDRESS }, deps([lead()]));
    expect(text.body).toMatch(/^Hi\n\n--\nAcme <HQ>\n1 Main St\nUnsubscribe: https:\/\/app\.example\/\S+\n$/);
    const placeholder = await unsubscribeForDirectSend({ userIds: ['u1'], to: 'pat@clinic.example', body: 'Bye {{unsubscribe_url}}', mailingAddress: ADDRESS }, deps([lead()]));
    expect(placeholder.body).toMatch(/^Bye https:\/\/app\.example\/\S+\n\n--\nAcme <HQ>\n1 Main St\n$/);
  });

  it('an email to someone who is not a lead is unchanged, address or not', async () => {
    expect(await unsubscribeForDirectSend({ userIds: ['u1'], to: 'friend@x.example', body: 'Hi', mailingAddress: ADDRESS }, deps([]))).toEqual({ body: 'Hi' });
  });

  it('outreachFooterForLead with known ids: both parts, a link signed for THAT lead, headers; no lookup', async () => {
    const leadRows = jest.fn();
    const r = await outreachFooterForLead(
      { userIds: ['u1'], to: 'pat@clinic.example', lead: { listId: 'L9', leadId: 'D9', email: 'pat@clinic.example' }, html: '<p>Hi</p>', text: 'Hi', mailingAddress: ADDRESS },
      { leadRows, customerFrontendUrl: 'https://app.example', backendUrl: 'https://api.example' },
    );
    expect(leadRows).not.toHaveBeenCalled();
    const href = /href="([^"]+)"/.exec(r.html)?.[1] ?? '';
    const q = new URL(href).searchParams;
    expect([q.get('listId'), q.get('leadId')]).toEqual(['L9', 'D9']);
    expect(verifyUnsubscribeSignature({ listId: 'L9', leadId: 'D9', email: 'pat@clinic.example', sig: q.get('sig') ?? '' })).toBe(true);
    expect(r.html).toContain('Acme &lt;HQ&gt;');
    expect(r.text).toMatch(/^Hi\n\n--\nAcme <HQ>\n1 Main St\nUnsubscribe: https:\/\/app\.example\//);
    expect(r.headers?.['List-Unsubscribe']).toMatch(/lists\/L9\/leads\/D9/);
  });

  it('outreachFooterForLead looks up the newest lead row when no ids are given; parts not given stay absent', async () => {
    const d = deps([lead({ leadId: 'old', createdAt: '2026-01-01T00:00:00Z' }), lead({ leadId: 'new', createdAt: '2026-12-01T00:00:00Z' })]);
    const r = await outreachFooterForLead({ userIds: ['u1'], to: 'pat@clinic.example', text: 'Hi', mailingAddress: null }, d);
    expect(r.html).toBeUndefined();
    expect(r.text).toMatch(/leadId=new/);
    expect(r.text).not.toContain('--\n\n'); // no empty address block
  });

  it('no lead row: requireLead returns nothing (sent as written); otherwise the address only', async () => {
    expect(await outreachFooterForLead({ userIds: ['u1'], to: 'friend@x.example', html: '<p>x</p>', mailingAddress: ADDRESS, requireLead: true }, deps([]))).toEqual({});
    const r = await outreachFooterForLead({ userIds: ['u1'], to: 'friend@x.example', html: '<p>x</p>', text: 'x', mailingAddress: ADDRESS }, deps([]));
    expect(r.headers).toBeUndefined();
    expect(r.html).toContain('Acme &lt;HQ&gt;');
    expect(r.text).toBe('x\n\n--\nAcme <HQ>\n1 Main St\n');
  });

  it('a lookup that fails throws (the caller refuses the send)', async () => {
    await expect(outreachFooterForLead({ userIds: ['u1'], to: 'pat@clinic.example', text: 'Hi', mailingAddress: null }, { leadRows: jest.fn().mockRejectedValue(new Error('down')) })).rejects.toThrow('down');
  });

  it("withLinkAndAddress never rewrites the agent's own links", () => {
    const out = withLinkAndAddress('<a href="https://mine">unsubscribe from my newsletter</a>', true, 'https://u', 'A');
    expect(out).toContain('href="https://mine"');
    expect(out).toContain('href="https://u"');
  });
});

describe('outreachFooterForLead: an empty part stays absent', () => {
  const { outreachFooterForLead } = require('../directSendUnsubscribe');
  it("a text-only draft (html '') never gets an HTML part that is only the footer", async () => {
    const r = await outreachFooterForLead({ userIds: ['u1'], to: 'pat@clinic.example', lead: { listId: 'L', leadId: 'D' }, html: '', text: 'Hi', mailingAddress: 'A' }, deps([]));
    expect(r.html).toBeUndefined();
    expect(r.text).toMatch(/^Hi\n\n--\nA\nUnsubscribe: /);
  });
});

describe('outreachFooterForLead: an email that already has its own unsubscribe link', () => {
  const { outreachFooterForLead } = require('../directSendUnsubscribe');
  const lead = { listId: 'L', leadId: 'D', email: 'pat@clinic.example' };

  it('written for a lead record (lead panel, lead draft): its own <a>Unsubscribe</a> is pointed at the lead\'s link, no second footer, address after the body', async () => {
    const r = await outreachFooterForLead({ userIds: ['u1'], to: lead.email, lead, html: '<p>Hi</p><a href="#">Unsubscribe</a>', mailingAddress: 'Acme' }, deps([]));
    expect(r.html).toMatch(/^<p>Hi<\/p><a href="https:\/\/app\.example\/crm-unsubscribe\?listId=L&leadId=D[^"]*">Unsubscribe<\/a><div [^>]*>Acme<\/div>$/);
    expect(r.html.match(/crm-unsubscribe/g)).toHaveLength(1);
  });

  it('written for a lead record with a placeholder: filled once, no second footer', async () => {
    const r = await outreachFooterForLead({ userIds: ['u1'], to: lead.email, lead, html: '<p>Hi <a href="{{unsubscribeUrl}}">out</a></p>', mailingAddress: null }, deps([]));
    expect(r.html.match(/crm-unsubscribe/g)).toHaveLength(1);
    expect(r.html).not.toContain('{{');
  });

  it('a send that only names an address (Emma send_email_from_sender) keeps the strict rule: its own anchors are not rewritten', async () => {
    const r = await outreachFooterForLead({ userIds: ['u1'], to: lead.email, html: '<p>Hi</p><a href="https://elsewhere.example">Unsubscribe from the webinar</a>', mailingAddress: null, requireLead: true }, deps([{ ...lead, createdAt: '1' }]));
    expect(r.html).toContain('href="https://elsewhere.example"');
    expect(r.html.match(/crm-unsubscribe/g)).toHaveLength(1); // the standard footer
  });
});
