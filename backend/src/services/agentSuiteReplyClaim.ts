/**
 * ENG-3295: AgentSuite reply claim lock + Remy welcome Block Kit builder.
 *
 * In AgentSuite customer channels, Remy and Hue can both see the same message. Before replying,
 * an agent claims `(channel, message ts)`; the first claimant wins for a TTL, re-claims by the
 * holder are idempotent, and any other agent gets `claimed_by`.
 *
 * Storage: the default store is in-process (TTL map). A durable shared store (DynamoDB conditional
 * put) is a persistence change and needs Harsha's pre-merge approval, so it is a follow-up; the
 * `ClaimStore` interface is the seam. Everything here is dark behind SLACK_START_PROVISION_ENABLED.
 */

export const DEFAULT_CLAIM_TTL_MS = 10 * 60 * 1000;

export interface ClaimRecord {
  agent: string;
  expiresAt: number;
}

export interface ClaimStore {
  get(key: string): Promise<ClaimRecord | undefined>;
  /** Write only if the key is absent or expired at `now`, or already held by `rec.agent`. Returns true on write. */
  putIfAvailable(key: string, rec: ClaimRecord, now: number): Promise<boolean>;
}

export class InMemoryClaimStore implements ClaimStore {
  private readonly map = new Map<string, ClaimRecord>();
  async get(key: string) {
    return this.map.get(key);
  }
  async putIfAvailable(key: string, rec: ClaimRecord, now: number) {
    const cur = this.map.get(key);
    if (cur && cur.expiresAt > now && cur.agent !== rec.agent) return false;
    this.map.set(key, rec);
    if (this.map.size > 10_000) {
      for (const [k, v] of this.map) if (v.expiresAt <= now) this.map.delete(k);
    }
    return true;
  }
}

export type ClaimResult =
  | { claimed: true; agent: string; expiresAt: number }
  | { claimed: false; claimed_by: string; expiresAt: number };

export function claimKey(channel: string, ts: string): string {
  return `${channel}:${ts}`;
}

/** ENG-3787: a claim that cannot be read is refused, so it never counts as nobody's or as everybody's. */
export class InvalidClaimError extends Error {}

/** Text only: a Slack ts sent as a number loses its trailing zeros and would name another message. */
const requiredText = (value: unknown): string => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new InvalidClaimError("channel, ts and agent are required and must be text");
  return text;
};

export async function claimReply(
  input: { channel: string; ts: string; agent: string; ttlMs?: number | null },
  store: ClaimStore,
  now: number = Date.now(),
): Promise<ClaimResult> {
  const channel = requiredText(input.channel);
  const ts = requiredText(input.ts);
  const agent = requiredText(input.agent).toLowerCase();
  if (input.ttlMs != null && !Number.isFinite(input.ttlMs)) throw new InvalidClaimError("ttlMs must be a number of milliseconds");
  const ttl = Math.min(Math.max(input.ttlMs ?? DEFAULT_CLAIM_TTL_MS, 1_000), 60 * 60 * 1000);
  const key = claimKey(channel, ts);
  const existing = await store.get(key);
  if (existing && existing.expiresAt > now && existing.agent === agent) {
    return { claimed: true, agent, expiresAt: existing.expiresAt };
  }
  const rec = { agent, expiresAt: now + ttl };
  if (await store.putIfAvailable(key, rec, now)) return { claimed: true, ...rec };
  const holder = (await store.get(key)) ?? existing!;
  return { claimed: false, claimed_by: holder.agent, expiresAt: holder.expiresAt };
}

// ---------------------------------------------------------------------------
// Welcome Block Kit builder (placeholder copy only — final wording is Requires: Me).
// ---------------------------------------------------------------------------

export interface WelcomeInput {
  companyName?: string;
  researchCounts: { competitors?: number; keywords?: number; audiences?: number; [k: string]: number | undefined };
  questions: string[];
  tasks: string[];
}

export const WELCOME_PLACEHOLDER_MARK = "[placeholder copy — final wording Requires: Me]";

export function buildRemyWelcomeBlocks(input: WelcomeInput): { text: string; blocks: unknown[] } {
  if (!Array.isArray(input.questions) || input.questions.length !== 2) throw new Error("exactly 2 questions required");
  if (!Array.isArray(input.tasks) || input.tasks.length !== 3) throw new Error("exactly 3 tasks required");
  const name = input.companyName?.trim() || "your team";
  const counts = Object.entries(input.researchCounts ?? {})
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
    .map(([k, v]) => `• ${k}: ${v}`)
    .join("\n");
  const text = `Welcome ${name} ${WELCOME_PLACEHOLDER_MARK}`;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: `Welcome, ${name}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Research so far*\n${counts || "• none yet"}` } },
    { type: "section", text: { type: "mrkdwn", text: `*Two questions*\n${input.questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}` } },
    { type: "section", text: { type: "mrkdwn", text: `*First three tasks*\n${input.tasks.map((t, i) => `${i + 1}. ${t}`).join("\n")}` } },
    { type: "context", elements: [{ type: "mrkdwn", text: WELCOME_PLACEHOLDER_MARK }] },
  ];
  return { text, blocks };
}

// ---------------------------------------------------------------------------
// member_joined_channel handler — once per channel.
// ---------------------------------------------------------------------------

export interface MemberJoinedDeps {
  enabled?: boolean;
  /** True when the channel was provisioned by AgentSuite (ENG-3293). */
  isAgentSuiteChannel: (channel: string) => Promise<boolean>;
  /** Load builder inputs for the channel; undefined = skip. */
  loadWelcomeInput: (channel: string) => Promise<WelcomeInput | undefined>;
  postMessage: (args: { channel: string; text: string; blocks: unknown[] }) => Promise<unknown>;
  /** Mark welcomed; returns false if already welcomed (dedupe on rejoin). */
  markWelcomed: (channel: string) => Promise<boolean>;
}

const welcomedChannels = new Set<string>();
export const inMemoryMarkWelcomed = async (channel: string) => {
  if (welcomedChannels.has(channel)) return false;
  welcomedChannels.add(channel);
  return true;
};

export async function handleAgentSuiteMemberJoined(
  event: { type?: string; channel?: string; user?: string },
  deps: MemberJoinedDeps,
): Promise<"posted" | "skipped"> {
  const enabled = deps.enabled ?? process.env.SLACK_START_PROVISION_ENABLED === "true";
  if (!enabled || event?.type !== "member_joined_channel" || !event.channel) return "skipped";
  if (!(await deps.isAgentSuiteChannel(event.channel))) return "skipped";
  const input = await deps.loadWelcomeInput(event.channel);
  if (!input) return "skipped";
  if (!(await deps.markWelcomed(event.channel))) return "skipped";
  const { text, blocks } = buildRemyWelcomeBlocks(input);
  await deps.postMessage({ channel: event.channel, text, blocks });
  return "posted";
}
