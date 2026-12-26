import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { META_HEALTH_TOOL_DEFINITIONS } from './metaToolkitHealth';
import { META_CATALOG_TOOL_DEFINITIONS } from './metaToolkitCatalogs';
import { META_PAGES_TOOL_DEFINITIONS } from './metaToolkitPages';

const ACCOUNT_READ_DEFINITIONS = [...META_HEALTH_TOOL_DEFINITIONS, ...META_CATALOG_TOOL_DEFINITIONS, ...META_PAGES_TOOL_DEFINITIONS];

/** ENG-3736: `campaign_ids` on the learning phase was ignored, so the answer covered the whole account. The other toolkit tools check their own arguments. */
export function assertMetaAccountReadArgs(name: string, args: any): void {
  const definition = ACCOUNT_READ_DEFINITIONS.find((d) => d.name === name);
  if (!definition) return;
  const unused = unusedArgs(args, ['limit', ...Object.keys(definition.inputSchema.properties)]);
  if (unused.length) throw new MetaToolkitRefusal(`${name} does not accept: ${unused.slice(0, 5).join(', ')}.`);
}
