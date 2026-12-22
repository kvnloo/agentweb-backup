// node --test backend/scripts/prepush/process.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, takeMachineLock } from './process.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'prepush-process-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const quiet = { cwd: dir, env: process.env, stdio: 'ignore' };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// A killed process stays visible as a zombie until its new parent collects it.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return process.platform !== 'linux'; }
};
async function gone(pid) { for (let i = 0; i < 40 && alive(pid); i += 1) await sleep(50); return !alive(pid); }
// Like npx: starts the real work as a child, writes down its pid, then waits (or exits with `code`).
const wrapper = (pidFile, code) => ['-e', `
  const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  ${code === undefined ? 'setInterval(() => {}, 1000)' : `process.exit(${code})`}`];
const posixOnly = { skip: process.platform === 'win32' && 'needs process groups and signals' };
const port = 47900 + (process.pid % 90);

test('runCheck: past its budget, the check and the process below it are both stopped', async () => {
  const pidFile = path.join(dir, 'timeout.pid');
  const r = await runCheck(process.execPath, wrapper(pidFile), { ...quiet, budgetMs: 1500 });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.status, 0);
  assert.equal(await gone(Number(readFileSync(pidFile, 'utf8'))), true);
});

test('runCheck: a failed check reports its exit code and leaves nothing running', posixOnly, async () => {
  const pidFile = path.join(dir, 'failed.pid');
  const r = await runCheck(process.execPath, wrapper(pidFile, 3), { ...quiet, budgetMs: 20000 });
  assert.deepEqual({ status: r.status, timedOut: r.timedOut }, { status: 3, timedOut: false });
  assert.equal(await gone(Number(readFileSync(pidFile, 'utf8'))), true);
});

test('runCheck: a passing check is 0; a missing command is an error, never a pass', async () => {
  assert.equal((await runCheck(process.execPath, ['-e', ''], { ...quiet, budgetMs: 20000 })).status, 0);
  const missing = await runCheck('no-such-command-eng3544', [], { ...quiet, budgetMs: 20000 });
  assert.equal(missing.error.code, 'ENOENT');
  assert.equal(missing.status, null);
});

test('runCheck: stopping the hook stops its check', posixOnly, async () => {
  const pidFile = path.join(dir, 'signal.pid');
  const module = JSON.stringify(fileURLToPath(new URL('./process.mjs', import.meta.url)));
  const hook = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runCheck } from ${module};
    await runCheck(process.execPath, ${JSON.stringify(wrapper(pidFile))}, { stdio: 'ignore', budgetMs: 60000 });`], { stdio: 'ignore' });
  let pid = 0;
  for (let i = 0; i < 100 && !pid; i += 1) { await sleep(50); try { pid = Number(readFileSync(pidFile, 'utf8')); } catch { /* not written yet */ } }
  assert.ok(pid);
  const exited = new Promise((resolve) => { hook.on('exit', resolve); });
  hook.kill('SIGTERM');
  assert.equal(await exited, 143);
  assert.equal(await gone(pid), true);
});

test('takeMachineLock: the second caller waits until the first releases', async () => {
  const release = await takeMachineLock({ port });
  let waited = 0;
  let second = null;
  const pending = takeMachineLock({ port, pollMs: 20, onWait: () => { waited += 1; } }).then((r) => { second = r; });
  await sleep(200);
  assert.equal(second, null);
  assert.equal(waited, 1);
  await release();
  await pending;
  assert.equal(typeof second, 'function');
  await second();
});

test('takeMachineLock: a holder that was killed does not block the next push', async () => {
  const module = JSON.stringify(fileURLToPath(new URL('./process.mjs', import.meta.url)));
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { takeMachineLock } from ${module};
    await takeMachineLock({ port: ${port} }); console.log('held');`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => { holder.stdout.once('data', resolve); });
  assert.equal(await takeMachineLock({ port, maxWaitMs: 0 }), null);
  holder.kill('SIGKILL');
  const release = await takeMachineLock({ port, pollMs: 20, maxWaitMs: 5000 });
  assert.equal(typeof release, 'function');
  await release();
});
