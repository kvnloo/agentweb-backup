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
import { ZOMA_UNAVAILABLE_TOOLS } from './zomaUnavailableTools';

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
    "Only when confirming a change whose preview returned approval_url: the approval code (ZA-…) the user got after approving the change " +
    'at that link. Never invent one; without it a change that can raise spend is refused.',
} as const;

/**
 * The tools a Databricks-origin caller sees: the same tools as every client (tools no customer can use today are
 * left off). Every tool that confirms changes also takes `approval_code`, so a client that validates arguments
 * against the schema can send it.
 */
export function databricksToolView<T extends { name: string }>(tools: T[]): T[] {
  return tools
    .filter((tool) => !ZOMA_UNAVAILABLE_TOOLS.has(tool.name))
    .map((tool) => {
      const schema = (tool as any).inputSchema;
      if (!schema?.properties || !('confirm' in schema.properties)) return tool;
      return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, approval_code: APPROVAL_CODE_PROPERTY } } };
    });
}
