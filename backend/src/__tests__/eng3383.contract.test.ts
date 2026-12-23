import {
  disabledAgentToolRefusal as refusal, markAgentServerDisabled as disable,
  markAgentServerEnabled as enable, resetDisabledAgentServers,
} from '../mcp/client/disabledAgentServers';
import { buildStdioChildEnv } from '../mcp/client/stdioChildEnv';

afterEach(resetDisabledAgentServers);

test('empty configuration allows tools and re-enabling affects only one namespace', () => {
  disable('');
  expect(refusal('_list')).toBeNull();
  expect(refusal('ads_list')).toBeNull();
  disable('ads');
  disable('crm');
  expect(refusal('ads_list')).toContain('Do not retry');
  enable('ads');
  expect(refusal('ads_list')).toBeNull();
  expect(refusal('crm_list')).toContain('crm_list');
});

test.each(['Ads_list', ' ads_list', 'ads _list', 'ads2_list'])('prefix matching is literal: %s', name => {
  disable('ads');
  expect(refusal(name)).toBeNull();
});

test('only permitted parent entries reach the child, with explicit overrides winning', () => {
  const parent = {
    PATH: '/bin', LC_ALL: 'C', HOME: undefined, AWS_SECRET_ACCESS_KEY: 'fixture',
    DATABASE_URL: 'fixture', ' PATH': 'invalid', XDG_CONFIG_HOME: '/config',
  };
  expect(buildStdioChildEnv(parent, { PATH: '/tools' })).toStrictEqual({
    PATH: '/tools', LC_ALL: 'C', XDG_CONFIG_HOME: '/config',
  });
  expect(parent.PATH).toBe('/bin');
  expect(buildStdioChildEnv({})).toStrictEqual({});
});
