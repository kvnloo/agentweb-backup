import express from "express";
import request from "supertest";
import {
  claimReply,
  InMemoryClaimStore,
  buildRemyWelcomeBlocks,
  handleAgentSuiteMemberJoined,
  WELCOME_PLACEHOLDER_MARK,
} from "../services/agentSuiteReplyClaim";
import { createAgentSuiteClaimRouter } from "../routes/agentSuiteClaim";

describe("ENG-3295 claimReply", () => {
  it("first agent wins, holder is idempotent, second agent gets claimed_by", async () => {
    const store = new InMemoryClaimStore();
    const a = await claimReply({ channel: "C1", ts: "1.1", agent: "Remy" }, store, 1000);
    expect(a).toMatchObject({ claimed: true, agent: "remy" });
    const again = await claimReply({ channel: "C1", ts: "1.1", agent: "remy" }, store, 2000);
    expect(again).toEqual(a);
    const b = await claimReply({ channel: "C1", ts: "1.1", agent: "hue" }, store, 3000);
    expect(b).toMatchObject({ claimed: false, claimed_by: "remy" });
  });

  it("claim expires after TTL and another agent can take it", async () => {
    const store = new InMemoryClaimStore();
    await claimReply({ channel: "C1", ts: "1.1", agent: "remy", ttlMs: 5000 }, store, 0);
    const b = await claimReply({ channel: "C1", ts: "1.1", agent: "hue" }, store, 6000);
    expect(b).toMatchObject({ claimed: true, agent: "hue" });
  });

  it("different messages are independent", async () => {
    const store = new InMemoryClaimStore();
    await claimReply({ channel: "C1", ts: "1.1", agent: "remy" }, store, 0);
    expect(await claimReply({ channel: "C1", ts: "1.2", agent: "hue" }, store, 0)).toMatchObject({ claimed: true });
  });

  it("rejects missing fields", async () => {
    await expect(claimReply({ channel: "", ts: "1", agent: "x" }, new InMemoryClaimStore())).rejects.toThrow();
  });
});

describe("ENG-3295 claim route auth", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });
  const app = () => {
    const a = express();
    a.use(express.json());
    a.use("/api/agentsuite", createAgentSuiteClaimRouter());
    return a;
  };
  const body = { channel: "C1", ts: "1.1", agent: "remy" };

  it("503 when the flag is off", async () => {
    process.env.SLACK_START_PROVISION_ENABLED = "false";
    process.env.AGENTSUITE_CLAIM_SERVICE_SECRET = "s3cret";
    await request(app()).post("/api/agentsuite/claim").set("x-service-secret", "s3cret").send(body).expect(503);
  });

  it("503 when the secret is unset (fail closed)", async () => {
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    delete process.env.AGENTSUITE_CLAIM_SERVICE_SECRET;
    await request(app()).post("/api/agentsuite/claim").send(body).expect(503);
  });

  it("401 on missing or wrong secret", async () => {
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    process.env.AGENTSUITE_CLAIM_SERVICE_SECRET = "s3cret";
    await request(app()).post("/api/agentsuite/claim").send(body).expect(401);
    await request(app()).post("/api/agentsuite/claim").set("x-service-secret", "nope!!").send(body).expect(401);
  });

  it("200 then 409 with claimed_by", async () => {
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    process.env.AGENTSUITE_CLAIM_SERVICE_SECRET = "s3cret";
    const a = app();
    await request(a).post("/api/agentsuite/claim").set("x-service-secret", "s3cret").send(body).expect(200);
    const r = await request(a)
      .post("/api/agentsuite/claim")
      .set("x-service-secret", "s3cret")
      .send({ ...body, agent: "hue" })
      .expect(409);
    expect(r.body.claimed_by).toBe("remy");
  });

  describe("ENG-3787 malformed claims", () => {
    const post = (a: express.Express, claim: object) =>
      request(a).post("/api/agentsuite/claim").set("x-service-secret", "s3cret").timeout(2000).send(claim);
    beforeEach(() => {
      process.env.SLACK_START_PROVISION_ENABLED = "true";
      process.env.AGENTSUITE_CLAIM_SERVICE_SECRET = "s3cret";
    });

    it.each([
      ["ttlMs as text", { ttlMs: "10m" }],
      ["ttlMs as a list", { ttlMs: [1, 2] }],
      ["ts as a number", { ts: 1766730000.12345 }],
      ["a blank channel", { channel: "  " }],
      ["a blank agent", { agent: " " }],
      ["channel as an object", { channel: { id: "C1" } }],
    ])("refuses %s and leaves the message free", async (_name, bad) => {
      const a = app();
      await post(a, { ...body, ...bad }).expect(400);
      await post(a, { ...body, agent: "hue" }).expect(200);
    });

    it("ttlMs null means the default, and the claim holds", async () => {
      const a = app();
      await post(a, { ...body, ttlMs: null }).expect(200);
      await post(a, { ...body, agent: "hue" }).expect(409);
    });

    it("answers with an error when the store fails", async () => {
      const a = express();
      a.use(express.json());
      const down = async () => { throw new Error("store down"); };
      a.use("/api/agentsuite", createAgentSuiteClaimRouter({ get: down, putIfAvailable: down }));
      a.use((_e: Error, _q: express.Request, res: express.Response, _n: express.NextFunction) => { res.status(500).json({ error: "failed" }); });
      await post(a, body).expect(500);
    });
  });
});

describe("ENG-3295 welcome builder + member_joined_channel", () => {
  const input = {
    companyName: "Acme",
    researchCounts: { competitors: 4, keywords: 20 },
    questions: ["Q1?", "Q2?"],
    tasks: ["T1", "T2", "T3"],
  };

  it("builds placeholder-marked Block Kit", () => {
    const { text, blocks } = buildRemyWelcomeBlocks(input);
    expect(text).toContain(WELCOME_PLACEHOLDER_MARK);
    const json = JSON.stringify(blocks);
    expect(json).toContain("competitors: 4");
    expect(json).toContain("1. Q1?");
    expect(json).toContain("3. T3");
  });

  it("validates question and task counts", () => {
    expect(() => buildRemyWelcomeBlocks({ ...input, questions: ["one"] })).toThrow();
    expect(() => buildRemyWelcomeBlocks({ ...input, tasks: ["a", "b"] })).toThrow();
  });

  const mkDeps = (over: Partial<Parameters<typeof handleAgentSuiteMemberJoined>[1]> = {}) => {
    const welcomed = new Set<string>();
    const postMessage = jest.fn().mockResolvedValue({ ok: true });
    return {
      postMessage,
      deps: {
        enabled: true,
        isAgentSuiteChannel: async () => true,
        loadWelcomeInput: async () => input,
        postMessage,
        markWelcomed: async (c: string) => (welcomed.has(c) ? false : (welcomed.add(c), true)),
        ...over,
      },
    };
  };
  const ev = { type: "member_joined_channel", channel: "C9", user: "U1" };

  it("posts once per channel, not on rejoin", async () => {
    const { deps, postMessage } = mkDeps();
    expect(await handleAgentSuiteMemberJoined(ev, deps)).toBe("posted");
    expect(await handleAgentSuiteMemberJoined(ev, deps)).toBe("skipped");
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("skips when flag off or channel not AgentSuite", async () => {
    const off = mkDeps({ enabled: false });
    expect(await handleAgentSuiteMemberJoined(ev, off.deps)).toBe("skipped");
    const foreign = mkDeps({ isAgentSuiteChannel: async () => false });
    expect(await handleAgentSuiteMemberJoined(ev, foreign.deps)).toBe("skipped");
    expect(off.postMessage).not.toHaveBeenCalled();
    expect(foreign.postMessage).not.toHaveBeenCalled();
  });
});
