import { ensureLemlistWebhooks, lemlistWebhookUrlFor, removeLemlistWebhooks, type HookApi } from "../lemlistEventRegistration";
import { LEMLIST_EVENT_TYPES } from "../lemlistEvents";

const BASE = "https://api.agentweb.pro";
const ACC = "lemlist-u1";
const SECRET = "test-secret";

const fakeApi = (hooks: Array<{ id: string; targetUrl: string; type?: string }>) => {
  const store = [...hooks];
  let n = 0;
  const api: jest.Mocked<HookApi> = {
    list: jest.fn(async () => [...store]),
    add: jest.fn(async (_k, input) => { const h = { id: `hoo_new${String(n++).padStart(5, "0")}`, targetUrl: input.targetUrl, type: input.type }; store.push(h); return h; }),
    del: jest.fn(async (_k, id) => { const i = store.findIndex(h => h.id === id); if (i >= 0) store.splice(i, 1); }),
  } as any;
  return { api, store };
};

describe("Lemlist webhook registration", () => {
  it("registers one webhook per event type, each with its own URL and the URL token as the secret", async () => {
    const { api } = fakeApi([]);
    const r = await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET });
    expect(r.created.sort()).toEqual([...LEMLIST_EVENT_TYPES].sort());
    const urls = api.add.mock.calls.map(c => c[1].targetUrl);
    expect(new Set(urls).size).toBe(LEMLIST_EVENT_TYPES.length);
    for (const c of api.add.mock.calls) {
      expect(c[1].targetUrl).toBe(lemlistWebhookUrlFor(BASE, SECRET, ACC, c[1].type));
      expect(c[1].targetUrl.endsWith(`/${c[1].secret}`)).toBe(true);
    }
  });

  it("is idempotent, and never touches the customer's own webhooks", async () => {
    const customer = { id: "hoo_zapier01", targetUrl: "https://hooks.zapier.com/abc", type: "emailsReplied" };
    const { api, store } = fakeApi([customer]);
    await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET });
    api.add.mockClear();
    const again = await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET });
    expect(api.add).not.toHaveBeenCalled();
    expect(again.present).toHaveLength(LEMLIST_EVENT_TYPES.length);
    expect(store).toContainEqual(customer);
    expect(api.del).not.toHaveBeenCalledWith("k", customer.id);
  });

  it("replaces our webhooks made with an old secret, and leaves another connection's alone", async () => {
    const stale = { id: "hoo_stale001", targetUrl: lemlistWebhookUrlFor(BASE, "old-secret", ACC, "emailsReplied"), type: "emailsReplied" };
    const otherAccount = { id: "hoo_other001", targetUrl: lemlistWebhookUrlFor(BASE, SECRET, "lemlist-u2", "emailsReplied"), type: "emailsReplied" };
    const { api } = fakeApi([stale, otherAccount]);
    const r = await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET });
    expect(api.del.mock.calls.map(c => c[1])).toEqual(["hoo_stale001"]);
    expect(r.removed).toBe(1);
  });

  it("treats Lemlist's duplicate-URL refusal as already registered, and rethrows anything else", async () => {
    const { api } = fakeApi([]);
    api.add.mockRejectedValueOnce(Object.assign(new Error("A webhook with this targetUrl already exists"), { status: 409 }));
    const r = await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET });
    expect(r.present).toHaveLength(1);
    api.add.mockRejectedValueOnce(Object.assign(new Error("Too many webhooks (max 200 per team)"), { status: 409 }));
    const { api: api2 } = fakeApi([]);
    api2.add.mockRejectedValueOnce(Object.assign(new Error("Too many webhooks (max 200 per team)"), { status: 409 }));
    await expect(ensureLemlistWebhooks(api2, { apiKey: "k", accountId: ACC, baseUrl: BASE, secret: SECRET })).rejects.toThrow("Too many");
  });

  it("registers nothing without a public address", async () => {
    const { api } = fakeApi([]);
    expect((await ensureLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: null, secret: SECRET })).status).toBe("no_public_url");
    expect(api.list).not.toHaveBeenCalled();
  });

  it("removes only this connection's webhooks", async () => {
    const mine = { id: "hoo_mine0001", targetUrl: lemlistWebhookUrlFor(BASE, SECRET, ACC, "emailsBounced") };
    const { api } = fakeApi([mine, { id: "hoo_zapier01", targetUrl: "https://hooks.zapier.com/abc" }]);
    expect(await removeLemlistWebhooks(api, { apiKey: "k", accountId: ACC, baseUrl: BASE })).toBe(1);
    expect(api.del.mock.calls.map(c => c[1])).toEqual(["hoo_mine0001"]);
  });
});
