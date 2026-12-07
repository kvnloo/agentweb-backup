/**
 * ENG-2840: an account cannot attach a name inside a domain that another account already uses. Every customer project lives in
 * AgentWeb's one Vercel team, so Vercel is not relied on to ask the second account for proof. Colleagues in one organization may.
 */
const mockPut = jest.fn();
const mockQuery = jest.fn();
const mockScan = jest.fn();
const mockGet = jest.fn();
const mockUpdate = jest.fn();
jest.mock("aws-sdk", () => ({
  __esModule: true,
  default: {
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        put: (...a: unknown[]) => mockPut(...a),
        query: (...a: unknown[]) => mockQuery(...a),
        scan: (...a: unknown[]) => mockScan(...a),
        get: (...a: unknown[]) => mockGet(...a),
        update: (...a: unknown[]) => mockUpdate(...a),
      })),
    },
  },
}));

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: { post: (...a: unknown[]) => mockAxiosPost(...a), get: (...a: unknown[]) => mockAxiosGet(...a) },
}));

const mockGetVercelToken = jest.fn();
jest.mock("../utils/secretsManager", () => ({ getVercelToken: (...a: unknown[]) => mockGetVercelToken(...a) }));

const mockGetUserById = jest.fn();
const mockGetOrgMembers = jest.fn();
jest.mock("../services/db", () => ({
  userDb: { getUserById: (...a: unknown[]) => mockGetUserById(...a) },
  orgDb: { getOrgMembers: (...a: unknown[]) => mockGetOrgMembers(...a) },
}));

import { addCustomDomain, domainFamily, verifyDomain } from "../services/customDomainService";

const answers = (value: unknown) => ({ promise: () => Promise.resolve(value) });
const held = (...rows: Array<[string, string]>) =>
  mockScan.mockReturnValue(answers({ Items: rows.map(([userId, domain]) => ({ userId, domain })) }));

const refused = /^Invalid domain: .* another AgentWeb account already uses/;
const expectNothingAdded = () => {
  expect(mockGetVercelToken).not.toHaveBeenCalled();
  expect(mockAxiosPost).not.toHaveBeenCalled();
  expect(mockPut).not.toHaveBeenCalled();
};

beforeEach(() => {
  jest.resetAllMocks();
  mockGetVercelToken.mockResolvedValue("test-vercel-token");
  mockAxiosPost.mockResolvedValue({ data: { verified: false, verification: [] } });
  mockPut.mockReturnValue(answers({}));
  mockQuery.mockReturnValue(answers({ Items: [] }));
  held();
  mockGetUserById.mockResolvedValue({ userId: "user-me" });
  mockGetOrgMembers.mockResolvedValue([]);
});

describe("domainFamily", () => {
  it.each([
    ["acme.com", "acme.com"],
    ["WWW.Acme.com.", "acme.com"],
    ["a.b.promo.acme.com", "acme.com"],
    ["shop.acme.co.uk", "acme.co.uk"],
    ["other.co.uk", "other.co.uk"],
    ["mine.github.io", "mine.github.io"],
  ])("%s belongs to %s", (host, family) => {
    expect(domainFamily(host)).toBe(family);
  });
});

describe("addCustomDomain and a domain another account uses", () => {
  it.each([
    ["the same name", "acme.com", "acme.com"],
    ["a subdomain of theirs", "acme.com", "promo.acme.com"],
    ["a sibling of theirs", "www.acme.com", "promo.acme.com"],
    ["the parent of theirs", "promo.acme.com", "acme.com"],
    ["a sibling under a two-part suffix", "www.acme.co.uk", "go.acme.co.uk"],
    ["theirs in capitals", "WWW.ACME.COM", "promo.acme.com"],
  ])("refuses %s before any Vercel call", async (_label, theirs, mine) => {
    held(["user-other", theirs]);

    await expect(addCustomDomain("user-me", "proj-1", mine)).rejects.toThrow(refused);

    expectNothingAdded();
  });

  it.each([
    ["a look-alike", "acme.com", "notacme.com"],
    ["another company under the same suffix", "acme.co.uk", "other.co.uk"],
    ["another owner under a hosting suffix", "theirs.github.io", "mine.github.io"],
  ])("still adds %s", async (_label, theirs, mine) => {
    held(["user-other", theirs]);

    await addCustomDomain("user-me", "proj-1", mine);

    expect(mockAxiosPost).toHaveBeenCalled();
    expect(mockPut).toHaveBeenCalled();
  });

  it("lets an account add another name in its own domain", async () => {
    held(["user-me", "acme.com"]);

    await addCustomDomain("user-me", "proj-2", "promo.acme.com");

    expect(mockPut).toHaveBeenCalled();
  });

  it("lets a colleague in the same organization add a name in it", async () => {
    held(["user-colleague", "acme.com"]);
    mockGetUserById.mockResolvedValue({ userId: "user-me", orgId: "org-1" });
    mockGetOrgMembers.mockResolvedValue([{ userId: "user-me" }, { userId: "user-colleague" }]);

    await addCustomDomain("user-me", "proj-2", "promo.acme.com");

    expect(mockGetOrgMembers).toHaveBeenCalledWith("org-1");
    expect(mockPut).toHaveBeenCalled();
  });

  it("refuses when any holder is outside the organization", async () => {
    held(["user-colleague", "acme.com"], ["user-other", "www.acme.com"]);
    mockGetUserById.mockResolvedValue({ userId: "user-me", orgId: "org-1" });
    mockGetOrgMembers.mockResolvedValue([{ userId: "user-me" }, { userId: "user-colleague" }]);

    await expect(addCustomDomain("user-me", "proj-2", "promo.acme.com")).rejects.toThrow(refused);

    expectNothingAdded();
  });

  it("lets the domain be added again on the project it is already on, whoever connected it", async () => {
    mockScan.mockReturnValue(answers({ Items: [{ userId: "user-gone", domain: "acme.com", vercelProjectId: "proj-1" }] }));

    await addCustomDomain("user-me", "proj-1", "www.acme.com");

    expect(mockPut).toHaveBeenCalled();
  });

  it("still refuses it on any other project", async () => {
    mockScan.mockReturnValue(answers({ Items: [{ userId: "user-gone", domain: "acme.com", vercelProjectId: "proj-1" }] }));

    await expect(addCustomDomain("user-me", "proj-2", "www.acme.com")).rejects.toThrow(refused);

    expectNothingAdded();
  });

  it("does not count a row the registration job claimed but never confirmed", async () => {
    mockScan.mockReturnValue(answers({ Items: [{ userId: "user-other", domain: "x.acme.com", vercelProjectId: "proj-9", unconfirmed: true }] }));

    await addCustomDomain("user-me", "proj-1", "www.acme.com");

    expect(mockPut).toHaveBeenCalled();
  });

  it.each(["co.uk", "github.io", "com.au"])("refuses the bare suffix %s", async (suffix) => {
    await expect(addCustomDomain("user-me", "proj-1", suffix)).rejects.toThrow(/^Invalid domain: .* shared suffix/);

    expectNothingAdded();
  });

  describe("when another account already shares the domain", () => {
    const rows = (mine: Record<string, unknown> = {}) =>
      mockScan.mockReturnValue(answers({ Items: [
        { userId: "user-me", domain: "acme.com", vercelProjectId: "proj-1", ...mine },
        { userId: "user-other", domain: "promo.acme.com", vercelProjectId: "proj-9" },
      ] }));

    it("still lets the caller add again the very host it has on that project", async () => {
      rows();

      await addCustomDomain("user-me", "proj-1", "acme.com");

      expect(mockPut).toHaveBeenCalled();
    });

    it("refuses a further name on that project", async () => {
      rows();

      await expect(addCustomDomain("user-me", "proj-1", "www.acme.com")).rejects.toThrow(refused);

      expectNothingAdded();
    });

    it("does not treat an unconfirmed row as already having it", async () => {
      rows({ unconfirmed: true });

      await expect(addCustomDomain("user-me", "proj-1", "acme.com")).rejects.toThrow(refused);

      expectNothingAdded();
    });
  });

  it("drops the unconfirmed mark when the domain is verified", async () => {
    mockGet.mockReturnValue(answers({ Item: { id: "d1", userId: "user-me", domain: "acme.com", vercelProjectId: "proj-1", status: "pending_verification" } }));
    mockUpdate.mockReturnValue(answers({}));
    mockAxiosGet.mockResolvedValue({ data: { verified: true, misconfigured: false } });

    await verifyDomain("d1", "user-me");

    expect(mockUpdate.mock.calls[0][0].UpdateExpression).toContain("REMOVE verificationRecords, #unconfirmed");
  });

  it("reads every page of the table", async () => {
    mockScan
      .mockReturnValueOnce(answers({ Items: [], LastEvaluatedKey: { id: "next" } }))
      .mockReturnValueOnce(answers({ Items: [{ userId: "user-other", domain: "acme.com" }] }));

    await expect(addCustomDomain("user-me", "proj-1", "promo.acme.com")).rejects.toThrow(refused);

    expect(mockScan).toHaveBeenCalledTimes(2);
    expect(mockScan.mock.calls[1][0].ExclusiveStartKey).toEqual({ id: "next" });
  });

  it("adds nothing when the lookup fails", async () => {
    mockScan.mockReturnValue({ promise: () => Promise.reject(new Error("table unavailable")) });

    await expect(addCustomDomain("user-me", "proj-1", "promo.acme.com")).rejects.toThrow("table unavailable");

    expectNothingAdded();
  });
});
