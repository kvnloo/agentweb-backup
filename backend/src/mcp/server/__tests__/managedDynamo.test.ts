import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { mcpToolRegistry as registry } from '../registry';
jest.mock('../../../services/evaluationPolicy', () => ({ enforceEvaluationTool: async () => {} }));
jest.mock('../../../services/funding/runFunding', () => ({ currentRunFunding: () => ({}) }));
const TOOLS = ['request_work', 'get_work', 'revise_work', 'cancel_work'];
function registeredWith(dynamo?: string, sqlite?: string) {
  if (dynamo !== undefined) process.env.MANAGED_WORK_DYNAMO = dynamo;
  if (sqlite !== undefined) process.env.MANAGED_WORK_DB = sqlite;
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  let names: string[] = [];
  try {
    jest.isolateModules(() => {
      const { mcpToolRegistry } = require('../registry');
      require('../managedWork');
      names = TOOLS.filter((name) => mcpToolRegistry.getTool(name));
    });
    return { names, logged: log.mock.calls.length };
  } finally {
    log.mockRestore();
    delete process.env.MANAGED_WORK_DB;
    delete process.env.MANAGED_WORK_DYNAMO;
  }
}
test.each([undefined, '', '0', 'false', 'FALSE', 'off', ' no '])('MANAGED_WORK_DYNAMO=%p is off: the module loads without the tools', (value) => {
  expect(registeredWith(value)).toEqual({ names: [], logged: 0 });
});
test.each([['true', undefined], ['2', undefined], ['1', 'invalid'], ['true', '/tmp/x.db']])(
  'a wrong setting (%p with SQLite %p) is logged and registers nothing, but never stops the backend',
  (dynamo, sqlite) => {
    expect(registeredWith(dynamo, sqlite)).toEqual({ names: [], logged: 1 });
  },
);
test('1 registers the four tools', () => {
  expect(registeredWith('1').names).toEqual(TOOLS);
});
jest.unmock('aws-sdk');
import AWS from 'aws-sdk';
import { ManagedStore, grantItem } from '../managedStore';
jest.mock('../../../config/constants', () => ({ TABLE_PREFIX: 'Dev-' }));
const local = process.env.MANAGED_MOTO_PORT ? describe : describe.skip;
local('real registry on loopback Moto', () => {
  const port = Number(process.env.MANAGED_MOTO_PORT);
  const config = {
    endpoint: `http://127.0.0.1:${port}`,
    region: 'us-west-2',
    accessKeyId: 'dummy',
    secretAccessKey: 'dummy',
    maxRetries: 0,
  };
  const table = 'Dev-AW-ManagedWork';
  const grants = table + 'Grants';
  let db: AWS.DynamoDB.DocumentClient, worker: ManagedStore;
  beforeAll(async () => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Bad local port');
    const api = new AWS.DynamoDB(config);
    for (const TableName of [table, grants])
      await api
        .createTable({
          TableName,
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'sk', KeyType: 'RANGE' },
          ],
          AttributeDefinitions: ['pk', 'sk'].map((AttributeName) => ({
            AttributeName,
            AttributeType: 'S',
          })),
          BillingMode: 'PAY_PER_REQUEST',
        })
        .promise();
    db = new AWS.DynamoDB.DocumentClient(config);
    worker = new ManagedStore(db, table);
    const ctor = jest.spyOn(AWS.DynamoDB, 'DocumentClient').mockImplementation(() => db);
    process.env.MANAGED_WORK_DYNAMO = '1';
    try {
      require('../managedWork');
      expect(ctor).toHaveBeenCalledTimes(1);
    } finally {
      ctor.mockRestore();
    }
  });
  afterAll(() => {
    delete process.env.MANAGED_WORK_DYNAMO;
  });
  const grant = {
    subject: 'alice',
    client: 'oauth:host',
    tenant: 'north',
    grant_id: 'one',
    project: 'campaign',
    source: 'logo:v1',
    brand: 'Sample',
    owner: 'staff',
    backup: 'backup',
    expires: Date.now() + 3600000,
    route: 'template',
    shared_id: 'approved',
  };
  const put = (g: Parameters<typeof grantItem>[0]) =>
    db.put({ TableName: grants, Item: grantItem(g) }).promise();
  const revoke = (g: typeof grant) =>
    db.delete({ TableName: grants, Key: { pk: grantItem(g).pk, sk: 'GRANT' } }).promise();
  const ctx = {
    userId: 'alice',
    agentUserId: 'alice',
    externalMcp: true,
    isInternal: false,
    authMethod: 'oauth',
    oauthClientId: 'host',
  };
  const brief = {
    goal: 'two draft ad concepts',
    source_refs: ['logo:v1'],
    constraints: 'draft only',
    request_key: 'one',
  };
  const call = (name: string, args: object, c: any = ctx) => registry.execute(name, args, c);

  const other = { ...ctx, oauthClientId: 'second' };
  test('separate client grants, scope equality, replay and revocation', async () => {
    await put(grant);
    const job = await call('request_work', brief);
    const get = (c = other) => call('get_work', { work_id: job.work_id }, c);
    await expect(get()).rejects.toThrow();
    const peer = { ...grant, client: 'oauth:second', grant_id: 'peer' };
    for (const mismatch of [
      { tenant: 'south' },
      { project: 'alternate' },
      { shared_id: 'different' },
      { shared_id: undefined },
      { source: 'other:v1' },
    ]) {
      await put({ ...peer, ...mismatch });
      await expect(get()).rejects.toThrow();
    }
    await put({ ...peer, subject: 'bob' });
    await expect(get({ ...other, userId: 'bob', agentUserId: 'bob' })).rejects.toThrow();
    await put(peer);
    expect(await get()).toEqual(job);
    for (const key of [
      'tenant',
      'subject',
      'project',
      'client',
      'grant_id',
      'shared_id',
      'oauthClientId',
    ])
      await expect(
        call('get_work', { work_id: job.work_id, [key]: 'approved' }, other),
      ).rejects.toThrow();
    expect(await call('request_work', brief, other)).toEqual(job);
    await revoke(peer);
    await expect(get()).rejects.toThrow();
    await expect(call('request_work', brief, other)).rejects.toThrow();
    expect(await get(ctx)).toEqual(job);
  });
  test('concurrent creation, revoke between reads and before transaction', async () => {
    const g = { ...grant, shared_id: 'race2' };
    await put(g);
    const second = new ManagedStore(new AWS.DynamoDB.DocumentClient(config), table);
    const [a, b] = await Promise.all([
      call('request_work', brief),
      second.execute('request_work', brief, ctx),
    ]);
    expect(a).toEqual(b);
    const client = new AWS.DynamoDB.DocumentClient(config);
    const isolated = new ManagedStore(client, table);
    const send = client.transactWrite.bind(client);
    let attempted = false;
    client.transactWrite = ((params: AWS.DynamoDB.DocumentClient.TransactWriteItemsInput) => ({
      promise: async () => {
        expect(params.TransactItems[0].ConditionCheck?.TableName).toBe(grants);
        expect(params.TransactItems[1].Put?.TableName).toBe(table);
        attempted = true;
        await revoke(g);
        return send(params).promise();
      },
    })) as typeof client.transactWrite;
    const key = { work_id: a.work_id };
    await expect(
      isolated.execute('cancel_work', { ...key, request_key: 'abort' }, ctx),
    ).rejects.toThrow();
    expect(attempted).toBe(true);
    await put(g);
    expect(await call('get_work', key)).toEqual(a);
    const read = client.get.bind(client);
    let removed = false;
    client.get = ((params: AWS.DynamoDB.DocumentClient.GetItemInput) => ({
      promise: async () => {
        const snapshot = await read(params).promise();
        if (params.TableName === table) {
          await revoke(g);
          removed = true;
        }
        return snapshot;
      },
    })) as typeof client.get;
    await expect(isolated.execute('get_work', key, ctx)).rejects.toThrow();
    expect(removed).toBe(true);
  });
  test.each(['shorter', 'bolder'])('repeated %s leaves delivered work editable', async (feedback) => {
    const h = { ...grant, shared_id: feedback, route: 'hermes', source: 'sample-intake:v1', brand: 'Synthetic' };
    await put(h);
    const { work_id } = await call('request_work', { ...brief, source_refs: [h.source] });
    const consume = () => worker.consumeDraft(h, async () => ['Sample Audio', 'Clinic Brief']);
    await consume();
    const get = () => call('get_work', { work_id });
    const edit = { work_id, artifact_id: (await get()).artifacts[1].artifact_id, base_version: 1, feedback, request_key: 'first' };
    await call('revise_work', edit);
    await consume();
    const delivered = await get();
    expect(delivered.artifacts[1].copy).toBe(feedback === 'shorter' ? 'Brief' : 'CLINIC BRIEF!');
    const retry = { ...edit, base_version: 2, request_key: 'again' };
    await expect(call('revise_work', retry)).rejects.toThrow();
    expect(await consume()).toBe(false);
    expect(await get()).toEqual(delivered);
    expect((await call('revise_work', { ...retry, feedback: feedback === 'shorter' ? 'bolder' : 'shorter' })).status).toBe('working');
  });
  test('revocation fences worker even with a live peer', async () => {
    const h = {
      ...grant,
      shared_id: 'race',
      route: 'hermes',
      source: 'sample-intake:v1',
      brand: 'Synthetic',
    };
    const peer = { ...h, client: 'oauth:second', grant_id: 'peer' };
    await put(h);
    await put(peer);
    await call('request_work', { ...brief, source_refs: [h.source] });
    const ticket = await worker.pullDraft(h);
    expect(ticket).toBeTruthy();
    await revoke(h);
    for (const binding of [h, peer])
      await expect(
        worker.completeDraft(binding, ticket!, ['Audio ideas', 'Brief notes']),
      ).rejects.toThrow();
  });
  (process.env.RUN_SYNTHETIC_HERMES === '1' ? test : test.skip)(
    'native registry -> isolated Hermes -> native retrieval and targeted revision',
    async () => {
      const one = {
        ...grant,
        route: 'hermes',
        source: 'sample-intake:v1',
        brand: 'Synthetic',
        shared_id: 'live',
      };
      const two = { ...one, client: 'oauth:second', grant_id: 'second' };
      await put(one);
      await put(two);
      const { work_id } = await call('request_work', { ...brief, source_refs: [one.source] });
      const consume = (binding: typeof one) =>
        worker.consumeDraft(binding, async () => {
          const result = require('node:child_process').spawnSync(
            'python',
            ['-IB', join(process.cwd(), '../../../sandbox/worker/runner.py')],
            { encoding: 'utf8', timeout: 55000 },
          );
          process.stderr.write(result.stderr);
          expect(result.status).toBe(0);
          expect(result.stderr).toContain('"served": "qwen3:4b"');
          expect(result.stderr).toContain('"calls": 1');
          return JSON.parse(result.stdout);
        });
      expect(await consume(one)).toBe(true);
      const first = await call('get_work', { work_id }, other);
      expect(first.status).toBe('delivered');
      expect(first.artifacts).toHaveLength(2);
      const edit = {
        work_id,
        artifact_id: first.artifacts[1].artifact_id,
        base_version: 1,
        feedback: 'bolder',
        request_key: 'edit',
      };
      expect((await call('revise_work', edit, other)).status).toBe('working');
      expect(await consume(two)).toBe(true);
      const revised = await call('get_work', { work_id });
      expect(revised.artifacts[0]).toEqual(first.artifacts[0]);
      expect(revised.artifacts[1]).toMatchObject({ artifact_id: edit.artifact_id, version: 2 });
      expect(revised.artifacts[1].preview).not.toBe(first.artifacts[1].preview);
      expect(await call('revise_work', edit, other)).toEqual(revised);
      expect(await consume(two)).toBe(false);
      process.stderr.write(
        JSON.stringify(
          [first, revised].map((j) =>
            j.artifacts.map(({ copy, version, sha256 }: any) => ({ copy, version, sha256 })),
          ),
        ) + '\n',
      );
    },
    120000,
  );
});
