/**
 * StackAdapt read-only reporting for Emma (ENG-2491). The tool body is shared with MCP: services/stackadapt/stackadaptTool.ts.
 * Offered only when the caller's org has a StackAdapt token (agentModeService.getFilteredTools).
 */
import { emmaToolRegistry } from './registry';
import { executeStackAdaptReportingTool, STACKADAPT_TOOL_DEFINITION, STACKADAPT_TOOL_NAME } from '../services/stackadapt/stackadaptTool';

emmaToolRegistry.register({
  name: STACKADAPT_TOOL_NAME,
  readOnly: true,
  requiresUserAccount: true,
  definition: STACKADAPT_TOOL_DEFINITION,
  execute: (args: unknown, context?: any) => executeStackAdaptReportingTool(args, context),
});
