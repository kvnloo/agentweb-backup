import { assertQueryOnly, scrubStackAdaptSecrets, stackAdaptQuery, StackAdaptError, STACKADAPT_GRAPHQL_URL } from '../stackadaptGraphqlClient';
import { ADVERTISERS_QUERY, CAMPAIGNS_QUERY } from '../stackadaptReporting';

const TOKEN = 'sa_live_TOPSECRET_token_9f8e7d';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

describe('StackAdapt GraphQL client is read-only by construction (ENG-2491)', () => {
  const MUTATIONS = [
    'mutation { deleteCampaign(id: "1") { id } }',
    'mutation Pause($id: ID!) { pauseCampaign(id: $id) { id } }',
    'query A { advertisers { nodes { id } } } mutation B { archiveAdvertiser(id: "1") { id } }',
    'subscription { campaignUpdated { id } }',
    'MUTATION { x }',
    '# just a comment\nmutation { x }',
    '"""block description"""\nmutation { x }',
    'query Q { a } \n schema { query: Q }',
    'type Campaign { id: ID }',
    '{ advertisers { nodes { id } } } { unbalanced',
    'query { advertisers { nodes { id } }',
    '',
    '   ',
  ];

  it.each(MUTATIONS)('refuses %j and never calls fetch', async (doc) => {
    const fetchImpl = jest.fn();
    await expect(stackAdaptQuery(TOKEN, doc, {}, { fetchImpl: fetchImpl as any })).rejects.toMatchObject({ kind: 'refused' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a mutation even when the token is missing (the guard runs first)', async () => {
    const fetchImpl = jest.fn();
    await expect(stackAdaptQuery('', 'mutation { x }', {}, { fetchImpl: fetchImpl as any })).rejects.toMatchObject({ kind: 'refused' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    '{ advertisers { nodes { id name } } }',
    'query Named($first: Int = 10, $f: Filter = { a: 1 }) { advertisers(first: $first) { nodes { id } } }',
    'query { campaigns(filterBy: { name: "mutation subscription" }) { nodes { id } } }',
    'fragment F on Advertiser { id name }\nquery { advertisers { nodes { ...F } } }',
    ADVERTISERS_QUERY,
    CAMPAIGNS_QUERY,
  ])('accepts the query-only document %j', (doc) => {
    expect(() => assertQueryOnly(doc)).not.toThrow();
  });

  it('sends a POST to the StackAdapt GraphQL endpoint with the token only in the Authorization header', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ data: { advertisers: { nodes: [] } } }));
    const data = await stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, { first: 5 }, { fetchImpl: fetchImpl as any });
    expect(data).toEqual({ advertisers: { nodes: [] } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(STACKADAPT_GRAPHQL_URL);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.body).not.toContain(TOKEN);
    expect(JSON.parse(init.body)).toEqual({ query: ADVERTISERS_QUERY, variables: { first: 5 } });
  });

  it.each([401, 403])('maps HTTP %i to unauthorized', async (status) => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ message: 'no' }, status));
    await expect(stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, {}, { fetchImpl: fetchImpl as any })).rejects.toMatchObject({ kind: 'unauthorized', status });
  });

  it('maps an UNAUTHENTICATED GraphQL error to unauthorized', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({ errors: [{ message: 'bad token', extensions: { code: 'UNAUTHENTICATED' } }] }));
    await expect(stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, {}, { fetchImpl: fetchImpl as any })).rejects.toMatchObject({ kind: 'unauthorized' });
  });

  it('maps HTTP 429 to rate_limited with Retry-After', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({}, 429, { 'retry-after': '30' }));
    await expect(stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, {}, { fetchImpl: fetchImpl as any })).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 30 });
  });

  it('scrubs the token from GraphQL error text and network errors', async () => {
    const echo = jest.fn().mockResolvedValue(jsonResponse({ errors: [{ message: `token ${TOKEN} has no access` }] }));
    const err1 = await stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, {}, { fetchImpl: echo as any }).catch((e) => e);
    expect(err1).toBeInstanceOf(StackAdaptError);
    expect(err1.message).not.toContain(TOKEN);

    const net = jest.fn().mockRejectedValue(new Error(`connect failed Authorization: Bearer ${TOKEN}`));
    const err2 = await stackAdaptQuery(TOKEN, ADVERTISERS_QUERY, {}, { fetchImpl: net as any }).catch((e) => e);
    expect(err2.kind).toBe('api_error');
    expect(err2.message).not.toContain(TOKEN);
  });

  it('scrubStackAdaptSecrets removes bearer credentials even without the token', () => {
    expect(scrubStackAdaptSecrets('Authorization: Bearer abc.def')).not.toContain('abc.def');
  });
});
