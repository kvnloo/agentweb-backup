/**
 * ENG-3215: tools of an MCP server switched off for the agent (`excludeFromAgent`).
 *
 * Production turned the `playwright` server off on 2026-11-26 (ENG-3187, Harsha's decision). Saved
 * schedules and prompts still name `playwright_browser_*`, so the model keeps calling them and each
 * call failed as a bare `Unknown tool: playwright_browser_navigate` — read by the model as a glitch
 * worth retrying, and counted by the failure-cluster loop as a handler bug. The tool did not break;
 * it was switched off. This records which tool prefixes belong to a switched-off server so the
 * registry can say so.
 */
const disabledPrefixes = new Set<string>();

export function markAgentServerDisabled(toolPrefix: string): void {
  if (toolPrefix) disabledPrefixes.add(toolPrefix);
}

export function markAgentServerEnabled(toolPrefix: string): void {
  disabledPrefixes.delete(toolPrefix);
}

/** Refusal text for a call to a switched-off server's tool, or null when the name is not one. */
export function disabledAgentToolRefusal(toolName: string): string | null {
  for (const prefix of disabledPrefixes) {
    if (toolName.startsWith(`${prefix}_`)) {
      return `Tool "${toolName}" is switched off for the agent in this deployment. ` +
        'Do not retry it or any other ' + `"${prefix}_" tool; use another available tool (for example web search or a page fetch) or tell the user this capability is currently off.`;
    }
  }
  return null;
}

/** Test-only. */
export function resetDisabledAgentServers(): void {
  disabledPrefixes.clear();
}
