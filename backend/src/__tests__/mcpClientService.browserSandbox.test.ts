/**
 * ENG-3187 phase B: how McpClientService starts the browser server in the sandbox, and that it does not start one where the sandbox is required but
 * missing. The sandbox's own behaviour is proven on a real host; this pins the backend's side of the contract with the wrapper.
 */
process.env.JWT_SECRET = 'test-jwt-secret-for-testing';

const mockStdio = jest.fn().mockImplementation(() => ({ onclose: null, onerror: null }));
const mockMakeSandboxWorkDir = jest.fn();
const mockDecide = jest.fn();

jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn().mockResolvedValue(null) } }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../utils/crypto', () => ({ decryptPassword: (value: string) => ({ password: value }) }));
jest.mock('../mcp/client/mcp_config', () => ({ internalMcpServers: {} }));
jest.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: jest.fn().mockImplementation((...args: any[]) => mockStdio(...args)),
}));
jest.mock('../mcp/client/browserSandbox', () => ({
  ...jest.requireActual('../mcp/client/browserSandbox'),
  makeSandboxWorkDir: (...args: any[]) => mockMakeSandboxWorkDir(...args),
  decideBrowserLaunch: (...args: any[]) => mockDecide(...args),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { McpClientService } from '../mcp/client/mcpClientService';
import { BROWSER_SANDBOX_WRAPPER } from '../mcp/client/browserSandbox';

const PROD_CONFIG = { transport: 'stdio' as const, command: 'npx', args: ['@playwright/mcp@latest'] };

describe('browser server in the sandbox (ENG-3187 phase B)', () => {
  let service: McpClientService;
  let workDir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng3187b-'));
    mockMakeSandboxWorkDir.mockImplementation(() => workDir);
    (McpClientService as any).playwrightBrowsersInstall = Promise.resolve();
    service = new McpClientService();
  });

  afterEach(async () => {
    await service.shutdown();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const lastTransportOptions = () => mockStdio.mock.calls[mockStdio.mock.calls.length - 1][0];

  it('starts it through sudo and the wrapper, in its own work folder, with only Playwright MCP arguments and its config inside that folder', async () => {
    mockDecide.mockResolvedValue({ sandboxed: true });
    const transport = await service.createTransport('playwright', PROD_CONFIG, 'user-1::chat-1');
    const options = lastTransportOptions();

    expect(options.command).toBe('/usr/bin/sudo');
    expect(options.args.slice(0, 2)).toEqual(['-n', BROWSER_SANDBOX_WRAPPER]);
    const mcpArgs: string[] = options.args.slice(2);
    // The wrapper runs the installed server itself: no npx package name, no local binary path.
    expect(mcpArgs.some((arg) => arg.includes('@playwright/mcp') || arg.includes('node_modules'))).toBe(false);
    expect(mcpArgs).toEqual(expect.arrayContaining(['--headless', '--isolated']));
    const configPath = mcpArgs[mcpArgs.indexOf('--config') + 1];
    expect(path.dirname(configPath)).toBe(workDir);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o640);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    for (const script of config.browser.initScript) {
      expect(path.dirname(script)).toBe(workDir);
      expect(fs.statSync(script).mode & 0o777).toBe(0o640);
    }
    expect(mcpArgs[mcpArgs.indexOf('--output-dir') + 1]).toBe(workDir);
    expect(options.cwd).toBe(workDir);
    expect(options.env).toEqual({ PATH: '/usr/bin:/bin' });

    // The folder (config included) goes with the transport.
    service.releaseTransportResources(transport);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it('starts no browser server when the launch is refused (sandbox required but missing or failing)', async () => {
    mockDecide.mockRejectedValue(new Error('MCP: the browser sandbox is not installed on this host; the browser server will not start (ENG-3187)'));
    await expect(service.createTransport('playwright', PROD_CONFIG, 'user-1::chat-2')).rejects.toThrow(/not installed/);
    expect(mockStdio).not.toHaveBeenCalled();
    expect(mockMakeSandboxWorkDir).not.toHaveBeenCalled();
  });

  it('passes no npx package name across when the local binary is missing (npx fallback)', async () => {
    mockDecide.mockResolvedValue({ sandboxed: true });
    (service as any).findPlaywrightMcpBin = () => ({ command: 'npx', args: ['@playwright/mcp@0.0.70'] });
    await service.createTransport('playwright', PROD_CONFIG, 'user-1::chat-3');
    const { args } = lastTransportOptions();
    expect(args.slice(0, 2)).toEqual(['-n', BROWSER_SANDBOX_WRAPPER]);
    expect(args.slice(2).some((arg: string) => arg.includes('@playwright/mcp'))).toBe(false);
    expect(args[2]).toBe('--headless');
  });

  it('decides the launch on the resolved command line, so a placeholder that becomes the browser server is caught', async () => {
    process.env.ENG3187_PW_PACKAGE = '@playwright/mcp@latest';
    mockDecide.mockRejectedValue(new Error('refused'));
    await expect(service.createTransport('pw', { transport: 'stdio', command: 'npx', args: ['${ENG3187_PW_PACKAGE}'] } as any)).rejects.toThrow('refused');
    expect(mockDecide).toHaveBeenCalled();
    delete process.env.ENG3187_PW_PACKAGE;
  });

  it('never starts a browser server outside the sandbox where one is required, whatever path reached the transport', () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => (service as any).createStdioTransport('playwright', PROD_CONFIG, 'user-1::chat-4', false)).toThrow(/must start inside the browser sandbox/);
      // A different browser server (not the installed package) cannot be sandboxed: refused, sandboxed or not.
      expect(() => (service as any).createStdioTransport('pw-bin', { transport: 'stdio', command: '/opt/x/playwright-mcp', args: [] }, 'user-1::chat-5', false)).toThrow(/not the installed Playwright MCP package/);
      expect(() => (service as any).createStdioTransport('pw-bin', { transport: 'stdio', command: '/opt/x/playwright-mcp', args: [] }, 'user-1::chat-6', true)).toThrow(/not the installed Playwright MCP package/);
      expect(mockStdio).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = saved;
    }
  });

  it('spawns a custom command named playwright-mcp as configured where the sandbox is not required (no swap for the bundled server)', async () => {
    await service.createTransport('pw-vendor', { transport: 'stdio', command: '/opt/agentweb/playwright-mcp', args: ['--flag'] } as any);
    expect(mockDecide).not.toHaveBeenCalled();
    const options = lastTransportOptions();
    expect(options.command).toBe('/opt/agentweb/playwright-mcp');
    expect(options.args).toEqual(['--flag']);
  });

  it('leaves other stdio servers alone', async () => {
    await service.createTransport('other', { transport: 'stdio', command: '/usr/bin/some-server', args: ['--flag'] } as any);
    expect(mockDecide).not.toHaveBeenCalled();
    expect(lastTransportOptions().command).toBe('/usr/bin/some-server');
  });
});
