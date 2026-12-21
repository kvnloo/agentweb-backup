/** The HubSpot calls the activity sync makes: the request each one sends (no free-text search; no 429 sleep), and how answers are read. */
jest.mock('axios');
import axios from 'axios';
import { HubSpotService } from '../hubspotService';

const post = axios.post as unknown as jest.Mock;
const get = axios.get as unknown as jest.Mock;
const svc = () => Object.assign(Object.create(HubSpotService.prototype), { authHeaders: async () => ({ Authorization: 'Bearer t' }) }) as HubSpotService;

beforeEach(() => { post.mockReset(); get.mockReset(); });

describe('searchContactsForAddress', () => {
  it('one search, three filter groups (email EQ, hs_additional_emails EQ, hs_additional_emails CONTAINS_TOKEN), no free-text query; marked so the 429 sleep is skipped', async () => {
    post.mockResolvedValue({ data: { results: [{ id: 1, properties: { email: 'pat@clinic.com' } }, { id: '1', properties: {} }, { id: 2, properties: { hs_additional_emails: 'pat@clinic.com' } }] } });
    const r = await svc().searchContactsForAddress('pat@clinic.com', ['hs_lead_status']);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, config] = post.mock.calls[0];
    expect(url).toMatch(/\/crm\/v3\/objects\/contacts\/search$/);
    expect(body).toEqual({
      filterGroups: [
        { filters: [{ propertyName: 'email', operator: 'EQ', value: 'pat@clinic.com' }] },
        { filters: [{ propertyName: 'hs_additional_emails', operator: 'EQ', value: 'pat@clinic.com' }] },
        { filters: [{ propertyName: 'hs_additional_emails', operator: 'CONTAINS_TOKEN', value: 'pat@clinic.com' }] },
      ],
      properties: ['email', 'hs_additional_emails', 'hs_lead_status'],
      limit: 100,
    });
    expect(body).not.toHaveProperty('query');
    expect(config).toMatchObject({ __hubspotRetried: true });
    expect(r.map((c) => c.id)).toEqual(['1', '2']); // distinct contacts
    expect(r.truncated).toBeUndefined();
  });

  it('more than one page: truncated (the caller treats it as ambiguous)', async () => {
    post.mockResolvedValue({ data: { results: [{ id: 1 }], paging: { next: { after: '100' } } } });
    expect((await svc().searchContactsForAddress('pat@clinic.com', [])).truncated).toBe(true);
  });

  it('an address with "*" (the operator\'s wildcard) is not searched: truncated, so nothing is written', async () => {
    const r = await svc().searchContactsForAddress('p*t@clinic.com', []);
    expect(r).toHaveLength(0);
    expect(r.truncated).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('contact create and read', () => {
  it('create posts the properties and returns the id; an answer without an id is an error (retried, then found by the 409)', async () => {
    post.mockResolvedValueOnce({ data: { id: 301 } });
    expect(await svc().createContactForActivity({ email: 'pat@clinic.com' })).toBe('301');
    expect(post.mock.calls[0][1]).toEqual({ properties: { email: 'pat@clinic.com' } });
    post.mockResolvedValueOnce({ data: {} });
    await expect(svc().createContactForActivity({ email: 'pat@clinic.com' })).rejects.toThrow(/without returning its id/);
  });

  it('the direct read asks for the identity properties and the given ones, live contacts only', async () => {
    get.mockResolvedValue({ data: { id: '7', properties: { email: 'pat@clinic.com' } } });
    expect(await svc().getContactForActivity('7', ['hs_lead_status'])).toEqual({ id: '7', properties: { email: 'pat@clinic.com' } });
    expect(get.mock.calls[0][1]).toMatchObject({ params: { properties: 'email,hs_additional_emails,hs_lead_status', archived: false }, __hubspotRetried: true });
  });
});
