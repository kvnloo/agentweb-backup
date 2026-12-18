/**
 * Line on a "connected" / "added" page: the agent that sent the link is waiting on it (zoma_status
 * wait=true) and carries on by itself. Kept in this import-free module so every connect flow (Meta,
 * Google, X, LinkedIn, payment) shares one text without pulling in the device flow's dependencies.
 */
export const ZOMA_AGENT_CONTINUES = 'You can close this tab. Your agent carries on by itself. If it does not, go back and say: "Check my Zoma setup".';
