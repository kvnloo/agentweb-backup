## ENG-3331: Zoma first-ad creation and launch mocked contract tests (2026-12-10)

Adds a client-driven Jest contract journey through the existing `executeMetaToolkitWrite`
and `executeMetaToolkitCreative` entry points: campaign → ad set → creative → ad →
separately approved campaign/ad-set/ad activation. A deterministic in-memory Meta fixture
preserves created IDs and relationships; real guards, currency normalization, preview-token
signing/consumption, and read-back verification run unchanged.

Covers PAUSED creation defaults, refusal of ACTIVE creates, explicit confirmation and token
binding (expiry, user, target, arguments, provider state, tampering), creation-token rejection
on activation, and replay of an outcome-unknown confirmation without another dispatch.
Every stage is exercised after its successful predecessors with provider rejection, timeout,
5xx, unreadable read-back, and mismatched state; creates also cover missing IDs and status-bearing
writes cover missing status. Launch errors retain recovery instructions, object IDs where
known, and throttling backoff. Readiness is checked again when confirming a launch.

Validation: `cd backend && npx jest src/mcp/__tests__/eng3331.zomaFirstAdLaunch.test.ts --runInBand --no-cache`
— **62 passed, 62 total**. Strict TypeScript compiler diagnostics scoped to the new file,
resolving real dependency types (`strict`, `noEmit`, `skipLibCheck`, `esModuleInterop`,
`resolveJsonModule`, ES2018/CommonJS, Node/Jest types): **0 diagnostics**.
Local CodeRabbit review: **0 findings** across both files.
HTTP, HTTPS, fetch, and socket connections are blocked and asserted unused; all provider
and persistence dependencies are injected/mocked. No dev server, browser, or live provider call.

Scope: this checks the production toolkit entry points with provider/shared-dispatch seams
mocked, not MCP transport, actual Meta delivery/review, billing storage, or live infrastructure.
Configured ACTIVE with effective status PENDING_REVIEW is preserved in the response.
Complexity: no production code, dependencies, persistence, or customer-facing copy added;
one test suite and this note. Rollback: remove these two files. Local commit only, no push.
