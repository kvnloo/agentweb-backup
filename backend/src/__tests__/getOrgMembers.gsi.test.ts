import { DocumentClient } from "aws-sdk/clients/dynamodb";

const mockQuery = jest.fn();
const mockGet = jest.fn(async (..._a: any[]) => ({}));
jest.mock("aws-sdk", () => {
  return {
    config: { update: jest.fn() },
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        query: (...args: any[]) => ({ promise: () => mockQuery(...args) }),
        scan: () => ({ promise: () => Promise.reject(new Error("scan() should not be called")) }),
        get: (...args: any[]) => ({ promise: () => mockGet(...args) }),
        put: () => ({ promise: () => Promise.resolve({}) }),
        update: () => ({ promise: () => Promise.resolve({}) }),
        delete: () => ({ promise: () => Promise.resolve({}) }),
        batchWrite: () => ({ promise: () => Promise.resolve({}) }),
      })),
    },
    S3: jest.fn(() => ({
      upload: jest.fn(),
      getObject: jest.fn(),
      deleteObject: jest.fn(),
    })),
  };
});

import { orgDb } from "../services/db";

describe("getOrgMembers via OrgIdIndex", () => {
  beforeEach(() => mockQuery.mockReset());

  it("queries the OrgIdIndex GSI with the correct partition key", async () => {
    mockQuery.mockResolvedValueOnce({
      Items: [
        { userId: "u1", orgId: "org-1" },
        { userId: "u2", orgId: "org-1" },
      ],
    });

    const members = await orgDb.getOrgMembers("org-1");
    expect(members).toHaveLength(2);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const args = mockQuery.mock.calls[0][0];
    expect(args.IndexName).toBe("OrgIdIndex");
    expect(args.KeyConditionExpression).toContain("orgId");
    expect(args.ExpressionAttributeValues[":orgId"]).toBe("org-1");
  });

  it("excludes tombstoned users", async () => {
    mockQuery.mockResolvedValueOnce({
      Items: [
        { userId: "u1", orgId: "org-1" },
        { userId: "deleted_abc", orgId: "org-1" },
      ],
    });
    const members = await orgDb.getOrgMembers("org-1");
    expect(members.map((m) => m.userId)).toEqual(["u1"]);
  });
});

// ENG-3401: the outreach-pause self-resume for a deleted org (unpauseAllowance) asks getOrgById(orgId, undefined, true); that must be a consistent read.
describe("getOrgById consistent flag", () => {
  beforeEach(() => mockGet.mockClear());
  it("sends ConsistentRead: true when asked for a consistent read, and not otherwise", async () => {
    await orgDb.getOrgById("org-1", undefined, true);
    expect(mockGet.mock.calls[0][0]).toEqual(expect.objectContaining({ Key: { orgId: "org-1" }, ConsistentRead: true }));
    await orgDb.getOrgById("org-1");
    expect(mockGet.mock.calls[1][0].ConsistentRead).toBeUndefined();
  });
});
