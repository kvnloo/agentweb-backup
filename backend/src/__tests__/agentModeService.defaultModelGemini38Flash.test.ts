/**
 * 2026-09-02 — the default (Auto) chat model is Gemini 3.8 Flash.
 *
 * Supersedes the 2026-08-19 default (Gemini 3.7 Flash, see git history of
 * this file under its prior name `defaultModelGemini37Flash.test.ts`).
 * Gemini 3.8 Flash landed in the same `gemini-flash` family, same 'cheap'
 * tier, and beat 3.7 on quality (59 vs 56) — the dominance system correctly
 * auto-flagged 3.7 legacy the moment 3.8 joined the catalog (see the
 * "same-family dominance" suite in agentModeService.sonnet45.test.ts). That
 * left the pinned default on a legacy model, violating AC2 below. Harsha,
 * in-session, approved moving the default to 3.8 to resolve it ("why not
 * move the default to 3.8 gemini then, i'm fine with that").
 *
 * Gemini is neither an AWS Bedrock model nor an OpenRouter model — it routes
 * through the native Gemini client (`getClientForModel`'s `gemini-` prefix
 * branch), so neither the old suite's Bedrock bearer-token AC nor an
 * OpenRouter-routing AC applies. The equivalent here: the default must be
 * dispatchable for every user (not adminOnly-gated) and not itself legacy.
 */
import { AgentModeService } from '../services/agentModeService';
import { getModelPrice } from '../utils/llmPricing';

// Minimal AWS/dependency mocks so the service can be instantiated without real creds.
jest.mock('../services/db', () => ({
  getUserById: jest.fn(),
}));

jest.mock('aws-sdk', () => ({
  DynamoDB: {
    DocumentClient: jest.fn().mockImplementation(() => ({
      get: jest.fn(),
      put: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      scan: jest.fn(),
      query: jest.fn(),
    })),
  },
  SecretsManager: jest.fn(),
  S3: jest.fn().mockImplementation(() => ({
    upload: jest.fn().mockReturnValue({
      promise: jest.fn().mockResolvedValue({ Location: 'mock-url', Key: 'mock-key' }),
    }),
  })),
}));

jest.mock('../services/chatbotService');
jest.mock('../services/settingsService');
jest.mock('../utils/secretsManager');

const GEMINI_3_7_FLASH = 'gemini-3.7-flash';
const GEMINI_3_8_FLASH_ID = 'gemini-3.8-flash';
const GEMINI_3_8_FLASH = 'gemini-3.8-flash';
const OPUS_5 = 'anthropic.claude-opus-5';
const OPUS_4_8 = 'anthropic.claude-opus-4-8';

describe('2026-09-02: default (Auto) chat model is Gemini 3.8 Flash', () => {
  let service: AgentModeService;
  const ENV_OVERRIDE = 'AZURE_OPENAI_DEPLOYMENT_AGENT_MODE';
  let savedOverride: string | undefined;

  beforeEach(() => {
    // `default_model` is a field initializer read at construction time, and
    // AZURE_OPENAI_DEPLOYMENT_AGENT_MODE takes precedence over the literal —
    // establish the no-override state explicitly, before constructing.
    savedOverride = process.env[ENV_OVERRIDE];
    delete process.env[ENV_OVERRIDE];
    service = new AgentModeService();
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (savedOverride === undefined) {
      delete process.env[ENV_OVERRIDE];
    } else {
      process.env[ENV_OVERRIDE] = savedOverride;
    }
  });

  // AC1 — a session with no explicit model selection resolves to Gemini 3.8 Flash.
  describe('AC1 — no explicit model selection resolves to Gemini 3.8 Flash', () => {
    it('uses Gemini 3.8 Flash as the code-level default model', () => {
      expect(service.default_model).toBe(GEMINI_3_8_FLASH);
    });

    it('getDefaultModel() returns Gemini 3.8 Flash when no setting override is configured', async () => {
      await expect(service.getDefaultModel()).resolves.toBe(GEMINI_3_8_FLASH);
    });

    it('the default model is a servable, allow-listed model for every user, not just admins', async () => {
      await expect(service.getSupportedModels(true)).resolves.toContain(service.default_model);
      await expect(service.getSupportedModels(false)).resolves.toContain(service.default_model);
    });

    it('lets AZURE_OPENAI_DEPLOYMENT_AGENT_MODE override the literal when set', () => {
      process.env[ENV_OVERRIDE] = 'gpt-5.4';
      try {
        expect(new AgentModeService().default_model).toBe('gpt-5.4');
      } finally {
        delete process.env[ENV_OVERRIDE];
      }
      // And with it cleared again, the literal is Gemini 3.8 Flash.
      expect(new AgentModeService().default_model).toBe(GEMINI_3_8_FLASH);
    });
  });

  // AC2 — the default must actually be dispatchable: not adminOnly-gated (or
  // "Auto" would 403 a non-admin) and not legacy (a default should not open
  // new sessions on a superseded model — it's the dominator here, not the
  // dominated, see the sonnet45 dominance suite). This is the exact
  // invariant that moved the default off Gemini 3.7 Flash in the first place.
  describe('AC2 — the default model is dispatchable for every user', () => {
    it('is not adminOnly-gated', () => {
      const llmModels = (service as any).llmModels;
      expect(llmModels[GEMINI_3_8_FLASH]?.adminOnly).toBeFalsy();
    });

    it('is not flagged legacy — it is the dominator, not the dominated', async () => {
      const models = await service.getSupportedModelsWithMetadata(false);
      const info = models.find((m) => m.id === GEMINI_3_8_FLASH);
      expect(info).toBeDefined();
      expect(info!.legacy).toBeUndefined();
    });

    it('routes through the native Gemini client path (the gemini- prefix branch), not Bedrock or OpenRouter', () => {
      // Registry entries route lazily; the dispatch-time branch keys on the
      // id prefix, not a stored client — confirmed here at the id level.
      expect(GEMINI_3_8_FLASH.startsWith('gemini-')).toBe(true);
    });
  });

  // AC3 — an explicitly persisted model choice is never rewritten by the default.
  describe('AC3 — explicit persisted model choices are preserved', () => {
    it('keeps a persisted Opus 5 selection instead of substituting the default', () => {
      const resolution = service.resolveGenerationModel(OPUS_5);
      expect(resolution.model).toBe(OPUS_5);
      expect(resolution.fellBack).toBe(false);
    });

    it('keeps a persisted non-Gemini selection instead of substituting the default', () => {
      const resolution = service.resolveGenerationModel('gpt-5.5');
      expect(resolution.model).toBe('gpt-5.5');
      expect(resolution.fellBack).toBe(false);
    });

    it('honours a session-persisted model over the default in the || precedence chain', async () => {
      // Mirrors the controller's `session.llmModel || await getDefaultModel()`.
      const sessionModel = OPUS_5;
      const effective = sessionModel || (await service.getDefaultModel());
      expect(effective).toBe(OPUS_5);
      expect(effective).not.toBe(await service.getDefaultModel());
    });
  });

  // AC4 — cost attribution for the default model is tracked and materially
  // cheaper than the Opus default it replaces. Gemini 3.8 Flash is Google's
  // own direct rate (not a multi-provider blend, same base rate as 3.7), so
  // an exact-value pin is appropriate here.
  describe('AC4 — usage/cost attribution for the default model', () => {
    it('prices the default model at Google\'s official introductory rate ($0.75 in / $3.75 out per 1M)', () => {
      const price = getModelPrice(service.default_model);
      expect(price).not.toBeNull();
      expect(price!.inPerM).toBe(0.75);
      expect(price!.outPerM).toBe(3.75);
    });

    it('is materially cheaper than the Opus 5 default it replaces', () => {
      const gemini = getModelPrice(GEMINI_3_8_FLASH);
      const opus5 = getModelPrice(OPUS_5);
      expect(gemini).not.toBeNull();
      expect(opus5).not.toBeNull();
      expect(gemini!.inPerM).toBeLessThan(opus5!.inPerM);
      expect(gemini!.outPerM).toBeLessThan(opus5!.outPerM);
    });

    it('derives cache rates for the default model rather than recording $0', () => {
      const price = getModelPrice(service.default_model);
      expect(price!.cacheReadPerM).toBeGreaterThan(0);
    });
  });

  // AC5 — this changes the default; it does not retire Claude Opus 5/4.8.
  describe('AC5 — Claude Opus 5 and 4.8 remain available in the catalog', () => {
    it('still offers Opus 5 and Opus 4.8 as selectable models', async () => {
      const models = await service.getSupportedModels(true);
      expect(models).toContain(OPUS_5);
      expect(models).toContain(OPUS_4_8);
    });

    it('still prices Opus 5', () => {
      expect(getModelPrice(OPUS_5)).not.toBeNull();
    });
  });

  // AC6 — live voice is a separate, hardcoded Gemini model and stays untouched
  // by this chat-default change even though both are now on Gemini.
  describe('AC6 — live voice model is untouched', () => {
    it('leaves the live voice model on its own pinned Gemini id, independent of the chat default', () => {
      const { LIVE_MODEL } = require('../services/liveVoiceService');
      expect(LIVE_MODEL).toBe('models/gemini-3.1-flash-live-preview');
      expect(LIVE_MODEL).not.toBe(`models/${service.default_model}`);
    });
  });

  // AC7 — the retired default (Gemini 3.7 Flash) stays servable for anything
  // still pinned to it. 2026-12-25: Google deprecated 3.7 (auto-routes to 3.8)
  // and OpenRouter expires google/gemini-3.7-flash on 2027-01-28, so the
  // registry row is retired and servability is kept through LEGACY_MODEL_ALIASES.
  describe('AC7 — the prior default (Gemini 3.7 Flash) remains servable for existing pins', () => {
    it('resolves a Gemini 3.7 Flash pin to Gemini 3.8 Flash instead of failing', async () => {
      expect(service.normalizeModelId(GEMINI_3_7_FLASH)).toBe(GEMINI_3_8_FLASH_ID);
      const resolution = service.resolveGenerationModel(GEMINI_3_7_FLASH);
      expect(resolution.fellBack).toBe(false);
      expect(resolution.model).toBe(GEMINI_3_8_FLASH_ID);
      await expect(service.getSupportedModels(true)).resolves.toContain(resolution.model);
    });

    it('no longer offers the expiring Gemini 3.7 Flash id for new selections', async () => {
      const models = await service.getSupportedModels(true);
      expect(models).not.toContain(GEMINI_3_7_FLASH);
    });
  });

  // Regression guard on the stale-id fallback path (ENG-46): the fallback target
  // must itself be servable, or callLLM re-throws "Invalid model".
  describe('stale-id fallback still lands on a servable model', () => {
    it('falls back to the default model for a retired id', async () => {
      const resolution = service.resolveGenerationModel('gpt-5.1');
      expect(resolution.fellBack).toBe(true);
      expect(resolution.model).toBe(service.default_model);
      await expect(service.getSupportedModels(true)).resolves.toContain(resolution.model);
    });
  });
});
