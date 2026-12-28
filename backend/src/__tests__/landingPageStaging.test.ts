/**
 * Tests for landing page staging/draft branch support.
 * Covers: github-edit with branch, read endpoints with branch,
 * publish (merge draft→main), and preview-url.
 */
import express from "express";
import request from "supertest";

// ─── Mocks ───────────────────────────────────────────────────────────────────

jest.mock("aws-sdk", () => {
  const mockFn = jest.fn().mockReturnValue({ promise: () => Promise.resolve() });
  return {
    __esModule: true,
    default: {
      DynamoDB: {
        DocumentClient: jest.fn().mockImplementation(() => ({
          put: mockFn, update: mockFn, get: mockFn, query: mockFn, delete: mockFn,
        })),
      },
      SecretsManager: jest.fn().mockImplementation(() => ({
        getSecretValue: jest.fn().mockReturnValue({
          promise: () => Promise.resolve({ SecretString: '{"apiKey":"test-key"}' }),
        }),
      })),
      config: { update: jest.fn() },
    },
    DynamoDB: {
      DocumentClient: jest.fn().mockImplementation(() => ({
        put: mockFn, update: mockFn, get: mockFn, query: mockFn, delete: mockFn,
      })),
    },
    SecretsManager: jest.fn().mockImplementation(() => ({
      getSecretValue: jest.fn().mockReturnValue({
        promise: () => Promise.resolve({ SecretString: '{"apiKey":"test-key"}' }),
      }),
    })),
    config: { update: jest.fn() },
  };
});

jest.mock("../middleware/auth", () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: "test-user-id", email: "test@example.com", isAdmin: false };
    next();
  },
  AuthenticatedRequest: {},
}));

jest.mock("../services/db", () => ({
  userDb: { getUserById: jest.fn() },
  orgDb: { getOrgById: jest.fn() },
  crmDb: {},
}));

const mockGetLandingPage = jest.fn();
const mockGetLandingPageById = jest.fn();
const mockGetPreviewDeploymentUrl = jest.fn();
const mockRecordPublish = jest.fn();
const mockMarkReverted = jest.fn();
const mockTriggerVercel = jest.fn();

jest.mock("../services/v0Service", () => ({
  generateLandingPage: jest.fn(),
  deployLandingPage: jest.fn(),
  iterateLandingPage: jest.fn(),
  getLandingPage: (...args: any[]) => mockGetLandingPage(...args),
  getLandingPageById: (...args: any[]) => mockGetLandingPageById(...args),
  resolveLandingPageLiveUrl: (page: any) =>
    Promise.resolve(page?.customDomainUrl || page?.deployedUrl || ""),
  getLandingPagesByOwner: jest.fn().mockResolvedValue([]),
  getLandingPagesByOrg: jest.fn().mockResolvedValue([]),
  listLandingPages: jest.fn().mockResolvedValue([]),
  deleteLandingPage: jest.fn(),
  deleteLandingPageByRecord: jest.fn(),
  updateLandingPageGtm: jest.fn(),
  updateLandingPageContext: jest.fn(),
  recordLandingPagePublish: (...args: any[]) => mockRecordPublish(...args),
  markLandingPagePublishReverted: (...args: any[]) => mockMarkReverted(...args),
  buildBrandEnrichedPrompt: jest.fn(),
  getDeploymentStatus: jest.fn(),
  getPreviewDeploymentUrl: (...args: any[]) => mockGetPreviewDeploymentUrl(...args),
  resolveVercelProjectId: jest.fn().mockImplementation((page: any) => Promise.resolve(page.vercelProjectId || null)),
  triggerVercelDeployment: (...args: any[]) => mockTriggerVercel(...args),
  getProjectEnvVars: jest.fn().mockResolvedValue({}),
  upsertEnvVar: jest.fn(),
  deleteEnvVar: jest.fn(),
  extractTemplateOutline: jest.fn(),
  BrandContext: {},
  INTEGRATIONS: { recaptcha: { siteKey: { envKey: "X" }, secretKey: { envKey: "Y" } } },
}));

jest.mock("../utils/secretsManager", () => ({
  getGitHubOrgToken: jest.fn().mockResolvedValue({ token: "ghp_test_token" }),
  getVercelToken: jest.fn().mockResolvedValue("vt_test_token"),
}));

// Mock axios for GitHub API calls
import axios from "axios";
jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;

// Helper to wrap partial data as a mock axios response
const axiosRes = (data: any) => ({ data, status: 200, statusText: "OK", headers: {}, config: {} } as any);

import landingPageGenerationRouter, { _resetRateLimitState } from "../routes/landingPageGeneration";

// ─── App setup ───────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());
app.use("/api/landing-pages/v0", landingPageGenerationRouter);

const TEST_PAGE = {
  id: "page-123",
  userId: "test-user-id",
  githubRepoUrl: "https://github.com/TestOrg/test-landing-page",
  deployedUrl: "https://test-landing-page.vercel.app",
  vercelProjectId: "prj_test123",
  status: "deployed",
};

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitState();
  mockGetLandingPage.mockResolvedValue(TEST_PAGE);
  // Routes go through authorizeLandingPageAccess (uses getLandingPageById)
  // for read+edit — owner fast-path passes when page.userId matches caller.
  mockGetLandingPageById.mockResolvedValue(TEST_PAGE);
  mockTriggerVercel.mockResolvedValue(undefined);
  mockRecordPublish.mockResolvedValue(undefined);
  mockMarkReverted.mockResolvedValue(undefined);
});

// =============================================================================
// Branch name validation
// =============================================================================
describe("Branch name validation", () => {
  it("FAIL: rejects invalid branch name in github-edit", async () => {
    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "test content",
        branch: "../../evil",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid branch name/);
  });

  it("FAIL: rejects branch without draft/ prefix", async () => {
    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "test content",
        branch: "feature/my-branch",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid branch name/);
  });

  it("FAIL: rejects short branch id", async () => {
    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "test content",
        branch: "draft/ab",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid branch name/);
  });

  it("SUCCESS: accepts valid draft branch name", async () => {
    // Mock the branch check (404 = doesn't exist) then branch creation then file commit
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 404 } }); // branch check
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "abc123" } })); // get main ref
    mockedAxios.post.mockResolvedValueOnce(axiosRes({})); // create branch
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ sha: "file-sha" })); // get file sha
    mockedAxios.put.mockResolvedValueOnce(axiosRes({ commit: { html_url: "https://github.com/commit/abc" } })); // commit

    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "export default function() { return <div>Hello</div> }",
        branch: "draft/agentweb-preview",
      });

    expect(res.status).toBe(200);
    expect(res.body.is_staging).toBe(true);
    expect(res.body.branch).toBe("draft/agentweb-preview");
  });
});

// =============================================================================
// PUT /github-edit with branch (staging mode)
// =============================================================================
describe("PUT /github-edit with draft branch", () => {
  it("SUCCESS: creates branch from main if it doesn't exist", async () => {
    // Branch doesn't exist → create it from main
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 404 } }); // branch check → 404
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "main-sha-123" } })); // get main HEAD
    mockedAxios.post.mockResolvedValueOnce(axiosRes({})); // create branch ref
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ sha: "file-sha" })); // get file SHA on branch
    mockedAxios.put.mockResolvedValueOnce(axiosRes({ commit: { html_url: "https://github.com/commit/new" } }));

    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "new content",
        branch: "draft/agentweb-preview",
      });

    expect(res.status).toBe(200);
    expect(res.body.is_staging).toBe(true);
    // Verify branch was created with correct ref
    expect(mockedAxios.post).toHaveBeenCalledWith(
      expect.stringContaining("/git/refs"),
      expect.objectContaining({
        ref: "refs/heads/draft/agentweb-preview",
        sha: "main-sha-123",
      }),
      expect.any(Object)
    );
  });

  it("SUCCESS: retries getFileSha when branch was just created (eventual consistency)", async () => {
    // Branch doesn't exist → create it from main
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 404 } }); // branch check → 404
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "main-sha-456" } })); // get main HEAD
    mockedAxios.post.mockResolvedValueOnce(axiosRes({})); // create branch ref
    // First getFileSha → 404 (eventual consistency delay)
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 404 } });
    // Retry getFileSha → success
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ sha: "file-sha-retry" }));
    mockedAxios.put.mockResolvedValueOnce(axiosRes({ commit: { html_url: "https://github.com/commit/retry" } }));

    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "retried content",
        branch: "draft/agentweb-preview",
      });

    expect(res.status).toBe(200);
    expect(res.body.is_staging).toBe(true);
    // Verify the PUT included the SHA from the retry
    expect(mockedAxios.put).toHaveBeenCalledWith(
      expect.stringContaining("/contents/app/page.tsx"),
      expect.objectContaining({ sha: "file-sha-retry" }),
      expect.any(Object)
    );
  }, 10000);

  it("SUCCESS: reuses existing branch", async () => {
    // Branch already exists
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "branch-sha" } })); // branch exists
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ sha: "file-sha" })); // get file SHA
    mockedAxios.put.mockResolvedValueOnce(axiosRes({ commit: { html_url: "https://github.com/commit/existing" } }));

    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "updated content",
        branch: "draft/agentweb-preview",
      });

    expect(res.status).toBe(200);
    expect(res.body.is_staging).toBe(true);
    // Branch creation should NOT have been called
    expect(mockedAxios.post).not.toHaveBeenCalledWith(
      expect.stringContaining("/git/refs"),
      expect.any(Object),
      expect.any(Object)
    );
  });

  it("SUCCESS: no branch param → commits to main (backward compat)", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ sha: "file-sha" })); // get file SHA
    mockedAxios.put.mockResolvedValueOnce(axiosRes({ commit: { html_url: "https://github.com/commit/main" } }));

    const res = await request(app)
      .put("/api/landing-pages/v0/generated/page-123/github-edit")
      .send({
        file_path: "app/page.tsx",
        content: "main content",
      });

    expect(res.status).toBe(200);
    expect(res.body.is_staging).toBe(false);
    expect(res.body.branch).toBe("main");
  });
});

// =============================================================================
// GET /files with branch
// =============================================================================
describe("GET /files with branch query param", () => {
  it("SUCCESS: reads files from draft branch", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({
        tree: [
          { path: "app/page.tsx", type: "blob", size: 500 },
          { path: "app/globals.css", type: "blob", size: 200 },
        ],
    }));

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/files?branch=draft/agentweb-preview");

    expect(res.status).toBe(200);
    expect(res.body.files).toHaveLength(2);
    // Verify the GitHub API was called with the draft branch
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining("/git/trees/draft/agentweb-preview?recursive=1"),
      expect.any(Object)
    );
  });

  it("SUCCESS: defaults to main when no branch param", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ tree: [{ path: "app/page.tsx", type: "blob", size: 500 }] }));

    const res = await request(app).get("/api/landing-pages/v0/generated/page-123/files");

    expect(res.status).toBe(200);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining("/git/trees/main?recursive=1"),
      expect.any(Object)
    );
  });

  it("FAIL: rejects invalid branch name", async () => {
    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/files?branch=evil-branch");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid branch name/);
  });
});

// =============================================================================
// GET /file-content with branch
// =============================================================================
describe("GET /file-content with branch query param", () => {
  it("SUCCESS: reads from draft branch", async () => {
    const fileContent = Buffer.from("export default function() {}").toString("base64");
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ content: fileContent, sha: "abc123" }));

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/file-content?path=app/page.tsx&branch=draft/agentweb-preview");

    expect(res.status).toBe(200);
    expect(res.body.content).toBe("export default function() {}");
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining("contents/app/page.tsx?ref=draft/agentweb-preview"),
      expect.any(Object)
    );
  });

  it("SUCCESS: defaults to main (no ref param)", async () => {
    const fileContent = Buffer.from("main content").toString("base64");
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ content: fileContent, sha: "def456" }));

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/file-content?path=app/page.tsx");

    expect(res.status).toBe(200);
    // Should NOT have ?ref= in the URL
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.not.stringContaining("?ref="),
      expect.any(Object)
    );
  });
});

// =============================================================================
// GET /commits with branch
// =============================================================================
describe("GET /commits with branch query param", () => {
  it("SUCCESS: lists commits from draft branch", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes([
        { sha: "abc123", commit: { message: "edit page", committer: { date: "2026-01-01" }, author: { name: "test" } } },
    ]));

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/commits?branch=draft/agentweb-preview");

    expect(res.status).toBe(200);
    expect(res.body.commits).toHaveLength(1);
    // Verify sha param was passed for branch filtering
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        params: expect.objectContaining({ sha: "draft/agentweb-preview" }),
      })
    );
  });
});

// =============================================================================
// POST /publish
// =============================================================================
describe("POST /publish", () => {
  /**
   * ENG-1488 (6470eb409) made publish read the draft's check-runs and require a completed,
   * non-cancelled "Tests" check before merging. It shipped with no test of its own AND
   * without updating this suite's ordered axios chains, so every publish test 500'd on
   * `checksRes.data` of an exhausted mock queue. CI could not catch it: no workflow runs
   * jest any more.
   *
   * Queue this immediately AFTER the pre-merge-SHA read and BEFORE the merge POST.
   */
  const DRAFT_SHA = "draft-head-sha";
  /**
   * ENG-1488 (6470eb409) inserted four GETs into publish and re-reads the draft ref twice
   * more, so the ordered chain each test queues is now, after the pre-merge main read:
   *   draft ref -> open PRs -> check-runs -> draft ref again -> draft ref before delete.
   * The PR lookup MUST be non-empty or the route POSTs to create one and eats the merge POST.
   * Both re-reads MUST match the first, or the route treats the draft as having moved.
   *
   * It shipped with no test of its own and without touching this suite; nothing caught it
   * because no CI workflow runs jest any more.
   */
  const queueTestsCheck = (
    check: Record<string, unknown> | null = {},
    sha: string = DRAFT_SHA,
    throughDelete = true,
  ) => {
    const ref = () => mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha } }));
    ref();                                                                   // draft ref
    mockedAxios.get.mockResolvedValueOnce(axiosRes([{ number: 1 }]));        // an open PR exists
    mockedAxios.get.mockResolvedValueOnce(
      axiosRes({
        check_runs: check === null ? [] : [{ name: "Tests", status: "completed", conclusion: "success", ...check }],
      })
    );
    if (check === null || check.status === "in_progress" || check.conclusion === "cancelled") return;
    ref();                                                                   // re-read: did the draft move?
    if (!throughDelete) return; // the merge fails in this test, so the pre-delete read never happens
    ref();                                                                   // re-read before delete
  };

  it("FAIL: missing branch → 400", async () => {
    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/draft branch name is required/);
  });

  it("FAIL: branch=main → 400", async () => {
    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "main" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/draft branch name is required/);
  });

  it("FAIL: invalid branch name → 400", async () => {
    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "evil/../../main" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid branch name/);
  });

  it("SUCCESS: merges branch and deletes it", async () => {
    // Read pre-merge main SHA
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck();
    // Merge succeeds
    mockedAxios.post.mockResolvedValueOnce(axiosRes({ sha: "merge-sha-123" }));
    // Delete branch succeeds
    mockedAxios.delete.mockResolvedValueOnce(axiosRes({}));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.merge_commit_sha).toBe("merge-sha-123");
    expect(res.body.deployed_url).toBe("https://test-landing-page.vercel.app");

    // Verify merge was called with correct params
    expect(mockedAxios.post).toHaveBeenCalledWith(
      expect.stringContaining("/merges"),
      expect.objectContaining({
        base: "main",
        // ENG-1488: merges the exact SHA whose Tests check was verified, not the branch ref —
        // otherwise the branch could move between the check and the merge.
        head: DRAFT_SHA,
      }),
      expect.any(Object)
    );

    // Verify branch deletion was called
    expect(mockedAxios.delete).toHaveBeenCalledWith(
      expect.stringContaining("/git/refs/heads/draft/agentweb-preview"),
      expect.any(Object)
    );

    // Verify publish history was recorded for later revert
    expect(mockRecordPublish).toHaveBeenCalledWith(
      "page-123",
      expect.objectContaining({
        preMergeSha: "pre-merge-sha",
        mergeSha: "merge-sha-123",
        branch: "draft/agentweb-preview",
      })
    );
  });

  it("SUCCESS: does not record publish history when pre-merge SHA is unreadable", async () => {
    // Reading pre-merge main fails — revert won't be offered for this publish
    mockedAxios.get.mockRejectedValueOnce(new Error("network"));
    queueTestsCheck();
    mockedAxios.post.mockResolvedValueOnce(axiosRes({ sha: "merge-sha-456" }));
    mockedAxios.delete.mockResolvedValueOnce(axiosRes({}));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    expect(res.status).toBe(200);
    expect(res.body.merge_commit_sha).toBe("merge-sha-456");
    expect(mockRecordPublish).not.toHaveBeenCalled();
  });

  it("SUCCESS: publish still succeeds when recording publish history fails", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck();
    mockedAxios.post.mockResolvedValueOnce(axiosRes({ sha: "merge-sha-789" }));
    mockedAxios.delete.mockResolvedValueOnce(axiosRes({}));
    mockRecordPublish.mockRejectedValueOnce(new Error("dynamo down"));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    expect(res.status).toBe(200);
    expect(res.body.merge_commit_sha).toBe("merge-sha-789");
  });

  it("SUCCESS: merge conflict (409) falls back to force-advancing main", async () => {
    // Read pre-merge main SHA
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck({}, "draft-tip-sha-abc");
    // Standard merge returns 409
    mockedAxios.post.mockRejectedValueOnce({
      response: { status: 409, data: { message: "Merge conflict" } },
    });
    // PATCH main ref (force-update)
    mockedAxios.patch.mockResolvedValueOnce(axiosRes({ ref: "refs/heads/main" }));
    // Delete draft branch
    mockedAxios.delete.mockResolvedValueOnce(axiosRes({}));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.merge_commit_sha).toBe("draft-tip-sha-abc");

    // Verify force-patch was called on main with the draft SHA
    expect(mockedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining("/git/refs/heads/main"),
      expect.objectContaining({ sha: "draft-tip-sha-abc", force: false }),
      expect.any(Object)
    );
  });


  // ENG-1488's gate itself — three refusal branches, none of which had a test.
  /*
   * NOTE on what this actually exercises, post-ENG-1839: with zero check runs the route now
   * makes a further call to `actions/workflows` to ask whether the repo has any CI at all.
   * This test's queue is exhausted by then, so that call throws and the FAIL-CLOSED catch
   * keeps the gate. The 409 is real and worth pinning, but it arrives via the error path, not
   * via the gate evaluating a repo that genuinely has CI.
   *
   * Deliberately not "fixed" by queueing a workflows response. The queue positions in this
   * suite are load-bearing — an earlier draft of the gate added one call and silently broke
   * 10 tests here, and CI runs no jest, so nothing would have caught it. The positive path
   * (`total_count: 0` → gate skipped) and the fail-closed paths are covered directly in
   * `routes.landingPageGeneration.test.ts`, where the mocks are reset per test rather than
   * queued.
   */
  it("ENG-1488 GATE: refuses to merge when the Tests check has not started", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck(null); // no check_runs at all

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    // Assert the REFUSAL, not merely "not 200" — a 500 from an exhausted axios queue or an
    // exception would satisfy that too, and would hide the very regression this pins.
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("required_tests_pending");
    expect(mockedAxios.post).not.toHaveBeenCalledWith(expect.stringContaining("/merges"), expect.anything(), expect.anything());
  });

  it("ENG-1488 GATE: refuses while the Tests check is still running", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck({ status: "in_progress", conclusion: null });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    // Assert the REFUSAL, not merely "not 200" — a 500 from an exhausted axios queue or an
    // exception would satisfy that too, and would hide the very regression this pins.
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("required_tests_pending");
    expect(mockedAxios.post).not.toHaveBeenCalledWith(expect.stringContaining("/merges"), expect.anything(), expect.anything());
  });

  it("ENG-1488 GATE: refuses when the Tests check was cancelled", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck({ conclusion: "cancelled" });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    // Assert the REFUSAL, not merely "not 200" — a 500 from an exhausted axios queue or an
    // exception would satisfy that too, and would hide the very regression this pins.
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("required_tests_pending");
    expect(mockedAxios.post).not.toHaveBeenCalledWith(expect.stringContaining("/merges"), expect.anything(), expect.anything());
  });

  it("FAIL: branch not found → 404", async () => {
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "pre-merge-sha" } }));
    queueTestsCheck({}, DRAFT_SHA, false);
    mockedAxios.post.mockRejectedValueOnce({
      response: { status: 404, data: { message: "Not found" } },
    });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/publish")
      .send({ branch: "draft/agentweb-preview" });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/Branch not found/);
  });
});

// =============================================================================
// POST /revert-publish
// =============================================================================
describe("POST /revert-publish", () => {
  const PUBLISHED_PAGE = {
    ...TEST_PAGE,
    lastPublish: {
      preMergeSha: "pre-merge-sha-aaa",
      mergeSha: "merge-sha-bbb",
      branch: "draft/agentweb-preview",
      publishedAt: "2026-06-01T00:00:00.000Z",
    },
  };

  it("FAIL: no recorded publish → 400", async () => {
    mockGetLandingPageById.mockResolvedValue(TEST_PAGE); // no lastPublish

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Nothing to revert/);
    expect(mockedAxios.patch).not.toHaveBeenCalled();
  });

  it("FAIL: publish already reverted → 400", async () => {
    mockGetLandingPageById.mockResolvedValue({
      ...PUBLISHED_PAGE,
      lastPublish: { ...PUBLISHED_PAGE.lastPublish, revertedAt: "2026-06-02T00:00:00.000Z" },
    });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/already been reverted/);
    expect(mockedAxios.patch).not.toHaveBeenCalled();
  });

  it("FAIL: page has no GitHub repo → 400", async () => {
    mockGetLandingPageById.mockResolvedValue({
      id: "page-123",
      userId: "test-user-id",
      lastPublish: PUBLISHED_PAGE.lastPublish,
    });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No GitHub repository/);
  });

  it("FAIL: main moved since publish → 409 (refuses to clobber newer changes)", async () => {
    mockGetLandingPageById.mockResolvedValue(PUBLISHED_PAGE);
    // Current main is NOT the merge commit this publish produced
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "newer-sha-xyz" } }));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/main has changed/);
    expect(mockedAxios.patch).not.toHaveBeenCalled();
    expect(mockMarkReverted).not.toHaveBeenCalled();
  });

  it("SUCCESS: force-resets main to pre-merge SHA, redeploys, marks reverted", async () => {
    mockGetLandingPageById.mockResolvedValue(PUBLISHED_PAGE);
    // Current main still at the publish merge commit
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "merge-sha-bbb" } }));
    // Force-reset main
    mockedAxios.patch.mockResolvedValueOnce(axiosRes({ ref: "refs/heads/main" }));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reverted_to_sha).toBe("pre-merge-sha-aaa");

    // main reset back to the pre-merge SHA via force
    expect(mockedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining("/git/refs/heads/main"),
      expect.objectContaining({ sha: "pre-merge-sha-aaa", force: true }),
      expect.any(Object)
    );
    // publish marked consumed so it can't be reverted twice
    expect(mockMarkReverted).toHaveBeenCalledWith("page-123", expect.any(String));
  });

  it("SUCCESS: names the page's own domain, not the Vercel address (ENG-3887)", async () => {
    const deployedUrl = "https://acme-1234.vercel.app";
    mockGetLandingPageById.mockResolvedValue({ ...PUBLISHED_PAGE, deployedUrl, customDomainUrl: "https://pages.acme.com" });
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "merge-sha-bbb" } }));
    mockedAxios.patch.mockResolvedValueOnce(axiosRes({ ref: "refs/heads/main" }));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.body).toMatchObject({ success: true, live_url: "https://pages.acme.com", deployed_url: deployedUrl });
    expect(res.body.message).toBe("Reverted the last publish. Your site at https://pages.acme.com will update shortly.");
  });

  it("SUCCESS: still succeeds when Vercel redeploy and mark-reverted fail", async () => {
    mockGetLandingPageById.mockResolvedValue(PUBLISHED_PAGE);
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "merge-sha-bbb" } }));
    mockedAxios.patch.mockResolvedValueOnce(axiosRes({ ref: "refs/heads/main" }));
    // Both non-fatal post-steps fail
    mockTriggerVercel.mockRejectedValueOnce(new Error("vercel down"));
    mockMarkReverted.mockRejectedValueOnce(new Error("dynamo down"));

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(200);
    expect(res.body.reverted_to_sha).toBe("pre-merge-sha-aaa");
  });

  it("FAIL: GitHub 404 during revert → 404", async () => {
    mockGetLandingPageById.mockResolvedValue(PUBLISHED_PAGE);
    // Reading main ref throws a GitHub 404
    mockedAxios.get.mockRejectedValueOnce({
      response: { status: 404, data: { message: "Not Found" } },
    });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/i);
  });

  it("FAIL: GitHub error during force-reset → 500", async () => {
    mockGetLandingPageById.mockResolvedValue(PUBLISHED_PAGE);
    mockedAxios.get.mockResolvedValueOnce(axiosRes({ object: { sha: "merge-sha-bbb" } }));
    mockedAxios.patch.mockRejectedValueOnce({
      response: { status: 422, data: { message: "Update is not a fast forward" } },
    });

    const res = await request(app)
      .post("/api/landing-pages/v0/generated/page-123/revert-publish");

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Failed to revert/);
  });
});

// =============================================================================
// GET /preview-url
// =============================================================================
describe("GET /preview-url", () => {
  it("FAIL: missing branch → 400", async () => {
    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/preview-url");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/draft branch name is required/);
  });

  it("FAIL: branch=main → 400", async () => {
    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/preview-url?branch=main");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/draft branch name is required/);
  });

  it("SUCCESS: returns preview URL from Vercel", async () => {
    mockGetPreviewDeploymentUrl.mockResolvedValueOnce({
      previewUrl: "https://test-landing-page-draft-session-12345678.vercel.app",
      buildStatus: "success",
    });

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/preview-url?branch=draft/agentweb-preview");

    expect(res.status).toBe(200);
    expect(res.body.previewUrl).toBe("https://test-landing-page-draft-session-12345678.vercel.app");
    expect(res.body.buildStatus).toBe("success");
    expect(mockGetPreviewDeploymentUrl).toHaveBeenCalledWith("prj_test123", "draft/agentweb-preview", undefined);
  });

  it('passes a requested commit SHA through to Vercel lookup', async () => {
    mockGetPreviewDeploymentUrl.mockResolvedValueOnce({ buildStatus: 'building' });
    const sha = 'a'.repeat(40);
    const res = await request(app).get(`/api/landing-pages/v0/generated/page-123/preview-url?branch=draft/agentweb-preview&commitSha=${sha}`);
    expect(res.status).toBe(200);
    expect(mockGetPreviewDeploymentUrl).toHaveBeenCalledWith('prj_test123', 'draft/agentweb-preview', sha);
  });

  it('rejects a malformed commit SHA', async () => {
    const res = await request(app).get('/api/landing-pages/v0/generated/page-123/preview-url?branch=draft/agentweb-preview&commitSha=invalid');
    expect(res.status).toBe(400);
    expect(mockGetPreviewDeploymentUrl).not.toHaveBeenCalled();
  });

  it("SUCCESS: returns not_found when no deployment exists for the branch", async () => {
    mockGetPreviewDeploymentUrl.mockResolvedValueOnce({
      buildStatus: "not_found",
      previewUrl: undefined,
    });

    const res = await request(app)
      .get("/api/landing-pages/v0/generated/page-123/preview-url?branch=draft/agentweb-preview");

    expect(res.status).toBe(200);
    expect(res.body.buildStatus).toBe("not_found");
  });
});
