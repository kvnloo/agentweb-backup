import { BROWSER_SANDBOX_WORK_ROOT as root, isSandboxWorkDir, sandboxedBrowserCommand } from '../mcp/client/browserSandbox';
import { browserNavigationRefusal as check } from '../mcp/client/playwrightContainment';

test('only direct work children qualify after normalization', () => {
  expect(isSandboxWorkDir(`${root}/session`)).toBe(true);
  for (const suffix of ['/session/sub', '/../other/session', '-old/session']) {
    expect(isSandboxWorkDir(root + suffix)).toBe(false);
  }
});

test('caller options stay behind the non-interactive wrapper', () => {
  const args = ['--headless', '--output-dir=two words'];
  expect(sandboxedBrowserCommand(args).args).toEqual(['-n', '/usr/local/sbin/agentweb-browser-run', ...args]);
});

test('local files are refused without resolution', async () => {
  const assertPublic = jest.fn();
  expect(await check('browser_navigate', { url: 'file:///fixture' }, { assertPublic })).toEqual(expect.any(String));
  expect(assertPublic).not.toHaveBeenCalled();
});

test('saturation and timeout fail closed alike and the slot is reusable', async () => {
  jest.useFakeTimers();
  try {
    const assertPublic = jest.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(undefined);
    const navigate = () => check('browser_navigate', { url: 'https://example.com/' }, {
      assertPublic, maxConcurrentChecks: 1, timeoutMs: 50,
    });
    const pending = navigate();
    const busy = await navigate();
    expect(busy).toMatch(/did not resolve/);
    expect(assertPublic).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(50);
    expect(await pending).toBe(busy);
    expect(await navigate()).toBeNull();
    expect(assertPublic).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});
