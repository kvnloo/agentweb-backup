/**
 * The twin suites only mean something when they talk to the twin. From 2026-08-06 they ran with
 * the default config, whose Slack stand-in throws on every call, so they could not pass (ENG-3689).
 */
import * as path from 'path';

const backendDir = path.resolve(__dirname, '../..');

type JestConfig = {
  roots: string[];
  testPathIgnorePatterns: string[];
  moduleNameMapper: Record<string, string>;
};

/** The config an npm script really uses: its `--config`, else Jest's default file. */
function configOfScript(name: string): JestConfig {
  const script: string = jest.requireActual(path.join(backendDir, 'package.json')).scripts[name];
  const file = /--config[= ](\S+)/.exec(script)?.[1] ?? 'jest.config.js';
  return jest.requireActual(path.join(backendDir, file));
}

function replacementFor(config: JestConfig, moduleName: string): string | undefined {
  const hit = Object.entries(config.moduleNameMapper).find(([pattern]) =>
    new RegExp(pattern).test(moduleName),
  );
  return hit?.[1];
}

describe('jest config of the twin run', () => {
  it.each(['@slack/web-api', 'stripe'])('uses the real %s package', (moduleName) => {
    expect(replacementFor(configOfScript('test:twins'), moduleName)).toBeUndefined();
  });

  it('keeps the other safety nets of the default run', () => {
    const { moduleNameMapper } = configOfScript('test');
    expect({
      ...configOfScript('test:twins').moduleNameMapper,
      '^@slack/web-api$': moduleNameMapper['^@slack/web-api$'],
    }).toEqual(moduleNameMapper);
  });

  it('runs the twin suites and nothing else', () => {
    const config = configOfScript('test:twins');
    expect(config.roots).toEqual(['<rootDir>/src/__tests__/twins']);
    expect(config.testPathIgnorePatterns).not.toContain('/__tests__/twins/');
  });

  it('leaves the default run on the throwing Slack stand-in, without the twin suites', () => {
    const config = configOfScript('test');
    expect(replacementFor(config, '@slack/web-api')).toBe('<rootDir>/__mocks__/slack-web-api.ts');
    expect(config.testPathIgnorePatterns).toContain('/__tests__/twins/');
  });
});
