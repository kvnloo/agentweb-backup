// How the pre-push hook starts, stops and queues its heavy checks (ENG-3544).
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';

const WINDOWS = process.platform === 'win32';

// npx and jest do their work in child processes. Killing only the process we started leaves those running with
// gigabytes of memory, so each check gets its own process group and the whole group is stopped.
function killTree(pid) {
  if (WINDOWS) { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); return; }
  // ESRCH: nothing is left. EPERM: macOS says this when only finished processes are left in the group.
  try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e; }
}

/**
 * Runs one check. Resolves to { status, timedOut, error } once nothing it started is still running.
 * Windows has no process groups: a timeout stops everything there too, but a check that exits by itself
 * can leave a child behind, as it could before.
 */
export function runCheck(cmd, args, { cwd, env, budgetMs, stdio = ['ignore', 'inherit', 'inherit'] }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio, detached: !WINDOWS });
    let timedOut = false;
    const stop = () => { if (child.pid) killTree(child.pid); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, budgetMs);
    // Its own group means Ctrl-C no longer reaches the check by itself.
    const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
    const handlers = Object.entries(signals).map(([name, code]) => [name, () => { stop(); process.exit(code); }]);
    for (const [name, handler] of handlers) process.on(name, handler);
    const finish = (result) => {
      clearTimeout(timer);
      for (const [name, handler] of handlers) process.off(name, handler);
      resolve({ status: null, timedOut, ...result });
    };
    child.on('error', (error) => finish({ error }));
    child.on('exit', (status) => { if (!WINDOWS) stop(); finish({ status }); });
  });
}

const LOCK_PORT = 47354;

/**
 * Waits until no other pre-push on this machine holds the lock, then takes it. Resolves to a release function.
 * The lock is a listening port on localhost: the system frees it when its owner dies, so it can't go stale.
 * After maxWaitMs it resolves to null and the caller goes on without the lock; the check itself still runs.
 */
export async function takeMachineLock({ port = LOCK_PORT, maxWaitMs = 10 * 60 * 1000, pollMs = 1000, onWait = () => {} } = {}) {
  const deadline = Date.now() + maxWaitMs;
  for (let waiting = false; ; waiting = true) {
    const server = net.createServer((socket) => socket.destroy());
    const error = await new Promise((resolve) => {
      server.once('error', resolve);
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(null));
    });
    if (!error) return () => new Promise((resolve) => { server.close(resolve); });
    if (error.code !== 'EADDRINUSE' || Date.now() >= deadline) return null;
    if (!waiting) onWait();
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}
