import AWS from 'aws-sdk';

/**
 * Non-secret config from SSM Parameter Store, loaded into process.env at boot.
 *
 * Why: the prod Elastic Beanstalk env is at its 4096-char environment-properties limit, so new
 * non-secret flags/dates live in SSM instead. Each parameter under the path becomes an env var
 * named after its last path segment, e.g. /agentweb/prod/config/ZOMA_OPEN_TESTER_UNTIL.
 *
 * Rules:
 *  - An env var that is already set always wins (EB properties stay the override), so moving a
 *    var is: create the parameter, deploy, read back, then remove the EB property.
 *  - Never throws and never blocks boot for long: on any error/timeout it logs once and keeps the
 *    existing env (code defaults then apply, same as before this loader existed).
 *  - Only plain String parameters; secrets stay in Secrets Manager.
 */
export const DEFAULT_SSM_CONFIG_TIMEOUT_MS = 3000;

export function ssmConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const stage = env.NODE_ENV === 'production' ? 'prod' : 'dev';
  return `/agentweb/${stage}/config/`;
}

const NAME_RE = /^[A-Z][A-Z0-9_]*$/;

export function applySsmParameters(
  params: Array<{ Name?: string; Value?: string; Type?: string }>,
  env: NodeJS.ProcessEnv = process.env,
): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const p of params) {
    const name = (p.Name || '').split('/').pop() || '';
    if (!NAME_RE.test(name) || p.Value === undefined || p.Type === 'SecureString') {
      if (name) skipped.push(name);
      continue;
    }
    if (env[name] !== undefined && env[name] !== '') {
      skipped.push(name); // EB property already set: it wins
      continue;
    }
    env[name] = p.Value;
    applied.push(name);
  }
  return { applied, skipped };
}

type SsmLike = Pick<AWS.SSM, 'getParametersByPath'>;

export async function loadSsmConfigEnv(opts: {
  ssm?: SsmLike;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
} = {}): Promise<{ applied: string[]; skipped: string[] }> {
  const env = opts.env ?? process.env;
  const path = ssmConfigPath(env);
  const ssm = opts.ssm ?? new AWS.SSM({ region: env.AWS_REGION || 'us-west-2' });
  const read = async () => {
    const all: Array<{ Name?: string; Value?: string; Type?: string }> = [];
    let NextToken: string | undefined;
    do {
      const page = await ssm
        .getParametersByPath({ Path: path, Recursive: false, WithDecryption: false, NextToken })
        .promise();
      all.push(...(page.Parameters || []));
      NextToken = page.NextToken;
    } while (NextToken);
    return all;
  };
  try {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error('timeout')), opts.timeoutMs ?? DEFAULT_SSM_CONFIG_TIMEOUT_MS);
    });
    const params = await Promise.race([read(), timeout]).finally(() => timer && clearTimeout(timer));
    const result = applySsmParameters(params, env);
    console.log(`[SsmConfigEnv] ${path}: applied ${result.applied.join(',') || 'none'}; env-wins/skipped ${result.skipped.join(',') || 'none'}`);
    return result;
  } catch (err) {
    console.warn(`[SsmConfigEnv] ${path} not loaded (${(err as Error).message}); using existing env and code defaults`);
    return { applied: [], skipped: [] };
  }
}
