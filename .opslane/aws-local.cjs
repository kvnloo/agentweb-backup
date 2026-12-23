// Points the app's AWS SDK v2 DynamoDB clients at a local DynamoDB (DYNAMODB_ENDPOINT), without
// changing the app's code. Loaded with NODE_OPTIONS="--require /opslane/aws-local.cjs".
const endpoint = process.env.DYNAMODB_ENDPOINT;
if (endpoint) {
  const AWS = require(require.resolve("aws-sdk", { paths: [process.cwd(), "/app"] }));
  const dynamodb = { endpoint };
  // The app gives every AWS client one keep-alive https agent (backend/src/utils/awsHttpOptions.ts), which cannot
  // send a request to a plain http endpoint: every read and write fails before it leaves. DynamoDB clients built
  // with an agent of their own do not inherit that one.
  if (/^http:\/\//i.test(endpoint.trim())) {
    dynamodb.httpOptions = { agent: new (require("node:http").Agent)({ keepAlive: true }) };
  }
  AWS.config.update({ dynamodb });
  // Record agent runs, so /api/admin/agent-runs has rows. The same setting in opslane.yml and in the Dockerfile did
  // not produce any (ENG-3585). Safe here only: this branch runs when DynamoDB is the local one.
  process.env.AGENT_RUNTIME_SPINE_ENABLED = "true";
  console.error(`[opslane-local] DynamoDB -> ${endpoint}`);
}
