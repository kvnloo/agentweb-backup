import { applySsmParameters, loadSsmConfigEnv, ssmConfigPath } from '../ssmConfigEnv';

const page = (Parameters: any[], NextToken?: string) => ({ promise: () => Promise.resolve({ Parameters, NextToken }) });

describe('ssmConfigEnv', () => {
  it('derives the path from NODE_ENV', () => {
    expect(ssmConfigPath({ NODE_ENV: 'production' } as any)).toBe('/agentweb/prod/config/');
    expect(ssmConfigPath({ NODE_ENV: 'development' } as any)).toBe('/agentweb/dev/config/');
  });

  it('sets unset vars, keeps EB-set vars, skips SecureString and bad names', () => {
    const env: any = { ZOMA_DATABRICKS_LAUNCH_ENABLED: 'true' };
    const r = applySsmParameters(
      [
        { Name: '/agentweb/prod/config/ZOMA_OPEN_TESTER_UNTIL', Value: '2026-11-30T00:00:00Z', Type: 'String' },
        { Name: '/agentweb/prod/config/ZOMA_DATABRICKS_LAUNCH_ENABLED', Value: 'false', Type: 'String' },
        { Name: '/agentweb/prod/config/SOME_SECRET', Value: 'x', Type: 'SecureString' },
        { Name: '/agentweb/prod/config/bad-name', Value: 'x', Type: 'String' },
      ],
      env,
    );
    expect(env.ZOMA_OPEN_TESTER_UNTIL).toBe('2026-11-30T00:00:00Z');
    expect(env.ZOMA_DATABRICKS_LAUNCH_ENABLED).toBe('true');
    expect(env.SOME_SECRET).toBeUndefined();
    expect(r.applied).toEqual(['ZOMA_OPEN_TESTER_UNTIL']);
  });

  it('pages through results', async () => {
    const calls: any[] = [];
    const ssm: any = {
      getParametersByPath: (req: any) => {
        calls.push(req);
        return req.NextToken
          ? page([{ Name: '/agentweb/prod/config/B', Value: '2', Type: 'String' }])
          : page([{ Name: '/agentweb/prod/config/A', Value: '1', Type: 'String' }], 't1');
      },
    };
    const env: any = { NODE_ENV: 'production' };
    const r = await loadSsmConfigEnv({ ssm, env });
    expect(r.applied).toEqual(['A', 'B']);
    expect(calls[0].Path).toBe('/agentweb/prod/config/');
    expect(calls[0].WithDecryption).toBe(false);
  });

  it('never throws on SSM errors or timeouts and leaves env alone', async () => {
    const env: any = { NODE_ENV: 'production', X: '1' };
    const err: any = { getParametersByPath: () => ({ promise: () => Promise.reject(new Error('AccessDenied')) }) };
    await expect(loadSsmConfigEnv({ ssm: err, env })).resolves.toEqual({ applied: [], skipped: [] });
    const hang: any = { getParametersByPath: () => ({ promise: () => new Promise(() => {}) }) };
    await expect(loadSsmConfigEnv({ ssm: hang, env, timeoutMs: 20 })).resolves.toEqual({ applied: [], skipped: [] });
    expect(env).toEqual({ NODE_ENV: 'production', X: '1' });
  });
});
