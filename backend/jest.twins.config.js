const base = require('./jest.config.js');

// The twin suites (npm run test:twins) must reach the twin over the network, so they need the
// real Slack client. The default config swaps in a stand-in that throws on every call.
const { '^@slack/web-api$': _slackStandIn, ...moduleNameMapper } = base.moduleNameMapper;

module.exports = {
  ...base,
  roots: ['<rootDir>/src/__tests__/twins'],
  testPathIgnorePatterns: ['/node_modules/'],
  moduleNameMapper,
};
