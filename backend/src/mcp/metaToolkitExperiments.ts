import axios from 'axios';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { cursorsOf, nextCursor } from './metaToolkitPaging';
import { graphReadData, metaFailureReason, noAnswerReason } from '../utils/metaErrorDetail';

/**
 * ENG-2919 slice 1: read-only Meta experiment (ad study) tools. A/B tests and conversion
 * lift studies are both `ad_study` nodes; creates/updates (delivery-changing) are a later
 * slice behind preview+confirm.
 */
export const EXPERIMENT_FIELDS = {
  list: 'id,name,type,start_time,end_time,canceled_time,created_time,updated_time',
  // ENG-3931: Meta gives 25 entries of a nested list unless asked for more.
  detail: 'id,name,type,description,start_time,end_time,canceled_time,created_time,updated_time,cells{id,name,treatment_percentage,adsets.limit(500),campaigns.limit(500)},objectives{id,name,type,is_primary}',
};

const names = ['ads_experiment_list_tests', 'ads_experiment_abtest_get_test', 'ads_experiment_lift_get_test'] as const;
const STUDY_TYPE: Record<string, string> = { ads_experiment_abtest_get_test: 'SPLIT_TEST', ads_experiment_lift_get_test: 'LIFT' };

export function isExperimentRead(name: string): boolean { return (names as readonly string[]).includes(name); }

export const EXPERIMENT_READ_DEFINITIONS = names.map((name) => ({
  name,
  description: ({
    ads_experiment_list_tests: 'List experiments (A/B split tests and conversion lift studies) on the selected Meta ad account. Read-only; returns one page and paging cursors.',
    ads_experiment_abtest_get_test: 'Read an A/B split test on the selected Meta ad account, including its cells and objectives. Read-only.',
    ads_experiment_lift_get_test: 'Read a conversion lift study on the selected Meta ad account, including its cells and objectives. Read-only.',
  })[name],
  inputSchema: {
    type: 'object',
    properties: {
      account_id: { type: 'string', description: 'Connected Meta ad account; optional when exactly one is connected.' },
      ...(name === 'ads_experiment_list_tests'
        ? {
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Results per page, 1 to 100. Defaults to 100.' },
          after: { type: 'string', description: 'Paging cursor: paging.cursors.after from the previous page. Omit for the first page.' },
        }
        : {
          study_id: {
            type: 'string', pattern: '^[0-9]+$',
            description: name === 'ads_experiment_lift_get_test'
              ? 'Conversion lift study ID (digits only), from ads_experiment_list_tests. A/B split tests use ads_experiment_abtest_get_test.'
              : 'A/B split test ID (digits only), from ads_experiment_list_tests. Lift studies use ads_experiment_lift_get_test.',
          },
        }),
    },
    ...(name === 'ads_experiment_list_tests' ? {} : { required: ['study_id'] }),
    additionalProperties: false,
  },
}));

/** Uses server-resolved, account-bound credentials; never caller supplied. */
import { signalsReadFailure } from './metaToolkitSignals';

export async function executeExperimentRead(...args: Parameters<typeof readExperiment>) {
  try {
    return await readExperiment(...args);
  } catch (error: any) {
    // ENG-3650: Meta not answering is refused like the catalog reads (400 with a next step), not thrown as an internal error.
    if (noAnswerReason(error)) throw new MetaToolkitRefusal('Could not read experiments from Meta: Meta request failed.', metaFailureReason(error));
    if (!error?.response || error instanceof MetaToolkitRefusal) throw error;
    return signalsReadFailure(error);
  }
}

async function readExperiment(
  name: string, args: any, credentials: { accountId: string; accessToken: string },
  graph: Pick<typeof axios, 'get'> = axios,
) {
  const def = EXPERIMENT_READ_DEFINITIONS.find((d) => d.name === name);
  if (!def) throw new MetaToolkitRefusal('Unknown experiment read tool.');
  args = Object.fromEntries(Object.entries(args ?? {}).filter(([k, v]) => !(k !== 'study_id' && typeof v === 'string' && v.trim() === '')));
  for (const key of Object.keys(args)) {
    if (!(key in def.inputSchema.properties)) throw new MetaToolkitRefusal(`Unsupported experiment argument: ${key}`);
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new MetaToolkitRefusal('limit must be an integer from 1 to 100.');
  if (args.after !== undefined && typeof args.after !== 'string') throw new MetaToolkitRefusal('after must be a string.');
  const base = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`;
  const account = `act_${credentials.accountId.replace(/^act_/, '')}`;
  const get = async (path: string, params: Record<string, unknown> = {}) => graphReadData(await graph.get(`${base}/${path}`, { params: { ...params, access_token: credentials.accessToken }, timeout: 15_000 }));

  if (name === 'ads_experiment_list_tests') {
    const studies = await get(`${account}/ad_studies`, { fields: EXPERIMENT_FIELDS.list, limit: args.limit ?? 100, ...(args.after !== undefined ? { after: args.after } : {}) });
    const cursors = cursorsOf(studies?.paging);
    return cursors ? { ...studies, paging: { ...studies.paging, cursors } } : studies;
  }
  if (typeof args.study_id !== 'string' || !/^\d+$/.test(args.study_id)) throw new MetaToolkitRefusal('study_id must be a numeric string.');
  // Ad studies are globally addressed: prove membership in the selected account before reading.
  let after: string | undefined;
  const seen = new Set<string>();
  for (let pages = 0; ; pages += 1) {
    if (pages >= 50) throw new MetaToolkitRefusal('That experiment is not in the selected ad account.');
    const owned = await get(`${account}/ad_studies`, { fields: 'id', limit: 100, ...(after ? { after } : {}) });
    // ENG-3663: an answer without a list is a failed read, not proof that the experiment is missing.
    if (!Array.isArray(owned.data)) return signalsReadFailure({ response: { data: owned } });
    if (owned.data.some((s: any) => String(s?.id) === args.study_id)) break;
    const next = nextCursor(owned.paging);
    if (!next || seen.has(next)) throw new MetaToolkitRefusal('That experiment is not in the selected ad account.');
    seen.add(next); after = next;
  }
  const study = await get(args.study_id, { fields: EXPERIMENT_FIELDS.detail });
  const expected = STUDY_TYPE[name];
  if (study?.type && String(study.type).toUpperCase() !== expected) {
    throw new MetaToolkitRefusal(`That experiment is type ${study.type}, not ${expected}; use the matching get tool.`);
  }
  return study;
}
