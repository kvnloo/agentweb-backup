/**
 * StackAdapt read-only reporting over MCP (ENG-2491). Same body as Emma's tool (services/stackadapt/stackadaptTool.ts).
 * The token is resolved from the authenticated caller's own org on every call; the tool takes no user or org argument.
 * Listed in tools/list and emma_search_tools only for a caller whose org has a StackAdapt token (toolDiscovery.ts).
 */
import { mcpToolRegistry } from './registry';
import { executeStackAdaptReportingTool, STACKADAPT_TOOL_DEFINITION, STACKADAPT_TOOL_NAME } from '../../services/stackadapt/stackadaptTool';
import { jsonResult } from './toolHelpers';

mcpToolRegistry.register({
  name: STACKADAPT_TOOL_NAME,
  readOnly: true,
  requiresUserAccount: true,
  definition: STACKADAPT_TOOL_DEFINITION,
  execute: async (args: unknown, context?: any) => jsonResult(await executeStackAdaptReportingTool(args, context)),
});
