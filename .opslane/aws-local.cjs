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
  // Secrets Manager can't be reached here. The app reads its Google Ads developer token there before it sends or logs
  // a request, so without a stand-in value no check can see what the app sends to Google. Other secrets still fail.
  const secrets = { "dev/AgentWeb/Google/Ads": { clientId: "placeholder", clientSecret: "placeholder", developerToken: "placeholder" } };
  const makeRequest = AWS.Service.prototype.makeRequest;
  AWS.Service.prototype.makeRequest = function (operation, params, callback) {
    const secret = operation === "getSecretValue" && secrets[params?.SecretId];
    if (!secret) return makeRequest.call(this, operation, params, callback);
    return { promise: async () => ({ SecretString: JSON.stringify(secret) }) };
  };
  console.error(`[opslane-local] DynamoDB -> ${endpoint}`);
}
