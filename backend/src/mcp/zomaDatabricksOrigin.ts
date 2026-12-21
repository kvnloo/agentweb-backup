/**
 * A Databricks-origin Zoma connection: how it is recognised and which tools it sees.
 *
 * History: ENG-2747 / ENG-2781 decision 4 (Harsha, 2026-11-03) made Zoma read-only on Databricks, because an agent
 * running inside a Databricks workflow can confirm its own previews. Stage 1 (Harsha, 2026-12-16) opened changes that
 * cannot raise spend. Stage 2 (Harsha, 2026-12-16; parity, Manan, 2026-12-21) opens every Zoma tool, as on every
 * other client, and puts a server-enforced human approval in front of changes that can raise spend
 * (zomaDatabricksApproval.ts).
 *
 * How a Databricks caller is recognised: Databricks connects to Zoma over OAuth, registering a client whose redirect
 * URI is on the customer's workspace host (documented as https://<workspace-hostname>/login/oauth/http.html). Any
 * OAuth client with a redirect URI on a Databricks host is treated as Databricks-origin. `aw_` keys and Zoma device
 * tokens carry no client, so the Databricks listing must offer OAuth only.
 */

/** Hosts Databricks serves workspaces from (AWS, Azure, GCP). Matched as a dot-boundary suffix. */
const DATABRICKS_HOST_SUFFIXES = [
  'databricks.com', // AWS and GCP workspaces
  'azuredatabricks.net', // Azure
  'databricks.azure.cn', // Azure China
  'cloud.databricks.us', // AWS GovCloud
  'databricksapps.com', // Databricks Apps
];

export function isDatabricksRedirectUri(uri: string): boolean {
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return DATABRICKS_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

export function isDatabricksClient(redirectUris: readonly string[] | null | undefined): boolean {
  return Array.isArray(redirectUris) && redirectUris.some((u) => typeof u === 'string' && isDatabricksRedirectUri(u));
}

const APPROVAL_CODE_PROPERTY = {
  type: 'string',
  description:
    'Only when a preview result or the user gave you an approval code (ZA-…): pass it when confirming that change. Never invent one; ' +
    'a change that can raise spend is otherwise made only when the user clicks Approve at its approval_url.',
} as const;

/**
 * The tools a Databricks-origin caller sees: exactly the tools this user gets on every client (the caller's list
 * is already filtered per user, e.g. catalog tools where catalogs are on: zomaUnavailableTools.ts). Every tool
 * that confirms changes also takes `approval_code`, so a client that validates arguments against the schema can
 * send it.
 */
export function databricksToolView<T extends { name: string }>(tools: T[]): T[] {
  return tools.map((tool) => {
    const schema = (tool as any).inputSchema;
    if (!schema?.properties || !('confirm' in schema.properties)) return tool;
    return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, approval_code: APPROVAL_CODE_PROPERTY } } };
  });
}
