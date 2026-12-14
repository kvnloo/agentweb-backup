/**
 * ENG-3259 (child of ENG-1452, OpenRouter migration C3): every non-test
 * backend/src file that still imports a direct LLM provider SDK instead of the
 * shared gateway. This list may only shrink — the ratchet test in
 * `src/__tests__/eng3259.directProviderSdkRatchet.test.ts` fails when a new file
 * adds a provider SDK import or when an entry here no longer imports one.
 *
 * Data only; nothing at runtime reads this module.
 */

export const DIRECT_PROVIDER_SDK_MODULES = [
  '@anthropic-ai/sdk',
  'openai',
  '@google/genai',
  '@google/generative-ai',
  '@google-cloud/vertexai',
  '@aws-sdk/client-bedrock-runtime',
] as const;

export interface DirectProviderException {
  /** Path relative to backend/, forward slashes. */
  file: string;
  sdk: (typeof DIRECT_PROVIDER_SDK_MODULES)[number];
  owner: string;
  /** ISO date by which the exception must be re-justified or removed. */
  reviewBy: string;
  removalCondition: string;
}

const GATEWAY_SEAM =
  'This file is the shared gateway seam itself (OpenAI-compatible client for OpenRouter); stays until the transport layer is replaced, and is the target every other entry migrates to.';

export const DIRECT_PROVIDER_SDK_EXCEPTIONS: readonly DirectProviderException[] = [
  { file: 'src/utils/llmClients.ts', sdk: 'openai', owner: 'Harsha (ENG-1816)', reviewBy: '2027-03-01', removalCondition: GATEWAY_SEAM },
  {
    file: 'src/utils/llmClients.ts',
    sdk: '@google/genai',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Direct Gemini client in the metered factory; remove when no consumer requests the Google client (ENG-1452 AC3).',
  },
  {
    file: 'src/utils/llmClients.ts',
    sdk: '@aws-sdk/client-bedrock-runtime',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Bedrock client in the metered factory; remove with the dead Bedrock grants once unused (ENG-1452 AC3).',
  },
  { file: 'src/services/funding/transport/llmTransport.ts', sdk: 'openai', owner: 'Harsha (ENG-1816)', reviewBy: '2027-03-01', removalCondition: GATEWAY_SEAM },
  { file: 'src/services/funding/transport/openRouterPlatformTransport.ts', sdk: 'openai', owner: 'Harsha (ENG-1816)', reviewBy: '2027-03-01', removalCondition: GATEWAY_SEAM },
  { file: 'src/services/funding/transport/apiKeyTransport.ts', sdk: 'openai', owner: 'Harsha (ENG-2108)', reviewBy: '2027-03-01', removalCondition: GATEWAY_SEAM },
  { file: 'src/services/funding/transport/customerRouteProvisioner.ts', sdk: 'openai', owner: 'Harsha (ENG-2108)', reviewBy: '2027-03-01', removalCondition: GATEWAY_SEAM },
  {
    file: 'src/services/chatbotService.ts',
    sdk: 'openai',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Chatbot constructs its own OpenAI client; remove when it calls through llmClients/callLLM.',
  },
  {
    file: 'src/services/agentMode/llmModelRegistry.ts',
    sdk: 'openai',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Type-only import of the OpenAI-compatible client used for the OpenRouter gateway; remove once the registry types come from the shared gateway module.',
  },
  {
    file: 'src/services/agentModeService.ts',
    sdk: 'openai',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'OpenAI-compatible client pointed at the gateway; remove when client construction moves behind the shared gateway factory.',
  },
  {
    file: 'src/services/codingAgentService.ts',
    sdk: '@anthropic-ai/sdk',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Coding agent still talks to Anthropic directly; remove after the C3 production canary proves gateway parity (ENG-1452 AC2/AC4).',
  },
  {
    file: 'src/services/liveVoiceService.ts',
    sdk: '@google/genai',
    owner: 'Harsha (ENG-1452)',
    reviewBy: '2027-03-01',
    removalCondition: 'Gemini Live realtime audio has no gateway equivalent; remove when the gateway supports realtime voice sessions.',
  },
  {
    file: 'src/emma/impl/searchResearch.ts',
    sdk: '@google/generative-ai',
    owner: 'Harsha (ENG-3269)',
    reviewBy: '2027-03-01',
    removalCondition: 'Legacy Gemini SDK used by search/research tools; remove when those calls route through llmClients/callLLM (ENG-1452 AC1).',
  },
];
