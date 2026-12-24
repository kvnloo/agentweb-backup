export type AimInput = any;
export type AimResult = any;

export interface AimOptions {
  config?: object;
  env?: object;
  now?: () => number;
  log?: any;
  autoSend?: boolean;
  waitUntil?: (task: Promise<any>) => void;
  sender?: object;
}

export interface Aim {
  stats: { errors: number; slow: number; held: number; refused: number };
  log: any;
  answerTest(input: AimInput): AimResult;
  servePage(input: AimInput): AimResult;
  signup(input: AimInput): AimResult;
  seen(input: AimInput): AimResult;
  codeFrom(cookies: unknown): string | null;
  fromOf(cookies: unknown): string | null;
  visit(input: AimInput): AimResult;
  liveKey(input: AimInput): AimResult;
  usage(input: AimInput): AimResult;
  toolUsage(input: AimInput): AimResult;
  paid(input: AimInput): AimResult;
  refunded(input: AimInput): AimResult;
  subscriptionEnded(input: AimInput): AimResult;
  milestone(input: AimInput): AimResult;
  installed(input: AimInput): AimResult;
  flush(): AimResult;
}

export declare function acceptRemoteMode(config: { platform?: string; company?: string }, env: object, response: { ok?: boolean; mode?: string } | null | undefined): void;
export declare function effectiveMode(config: { platform?: string; company?: string; mode?: string; stay_test?: boolean }, env: object): "test" | "live";
export declare function createAim(options?: AimOptions): Aim;
export declare function agentOf(headers: unknown): { family: string; cls: "agent" | "crawler" } | null;
export declare function networkOf(headers: unknown, env?: Record<string, string | undefined>): "openai" | "anthropic" | "perplexity" | null;
export declare function codeFrom(cookies: unknown): string | null;
export declare function fromOf(cookies: unknown): string | null;
export declare function aiFrom(input?: { headers?: unknown; url?: unknown }): string | null;
export declare function startSender(options?: Record<string, unknown>): any;
export declare function watchMode(file: string, config?: object, interval?: number): any;
export declare function stopModeWatch(): void;
export declare function senderFor(dir: string): any;
export declare function stopSenders(): void;
export declare function waitWords(why: string): string;
export declare function resetWaiting(): void;
export declare function missingSecretWords(names: readonly string[]): string;
export declare function droppedWords(word: unknown): string;
export declare function autoSendOn(env?: object): boolean;
export declare function onServerless(env?: object): boolean;
export declare function inTestRun(env?: object): boolean;
export declare function devServer(env?: object): boolean;
export declare function platformKey(env?: object): string;

export declare const KIT: Readonly<{ name: string; version: string }>;
export declare const PATHS: readonly string[];
export declare const CHOSEN_OK: readonly string[];
export declare const AI_AGENTS: readonly (readonly [token: string, family: string, cls: "agent" | "crawler"])[];
export declare const AI_NETWORKS: Readonly<Record<"openai" | "anthropic" | "perplexity", string>>;
export declare const NO_REFUND_ID: string;
/** Since 0.1.36: what paid() and refunded() warn once and answer as `warning` when an id is not a payment provider's id's shape. */
export declare const BAD_PAYMENT_ID: string;
export declare const NEW_FOR_MS: number;
export declare const CODE_SHAPE: RegExp;
export declare const COOKIE: string;
export declare const FIRST_SEND_MS: number;
export declare const SEND_EVERY_MS: number;
export declare const PLATFORM_KEY: RegExp;
export declare const SERVERLESS_HOSTS: readonly string[];
export declare const TEST_RUNNERS: readonly string[];
export declare const KIT_WORDS: Readonly<Record<string, string>>;
export declare const SEND_FAILED: string;
export declare const TEST_RUN_WORDS: string;
export declare const MODE_WATCH_MS: number;
export declare const PARKED_MAX: number;
export declare const WAIT_WORDS: Readonly<Record<string, string>>;
export declare const NO_WAIT_UNTIL: string;
export declare const NO_FLUSH_LAMBDA: string;
export declare const SEND_DEAD_MS: number;
export declare function folderTakenWords(dir: string): string;
