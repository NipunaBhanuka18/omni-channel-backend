import assert from "node:assert/strict";
import { getDynamoDBClientConfig, isLocalDynamoEnvironment } from "../shared/utils/dynamodb-config";

const local = getDynamoDBClientConfig({ NODE_ENV: "development" });
assert.equal(local.region, "us-east-1");
assert.equal(local.endpoint, "http://127.0.0.1:8000");
assert.deepEqual(local.credentials, { accessKeyId: "test", secretAccessKey: "test" });

const override = getDynamoDBClientConfig({ DYNAMODB_ENDPOINT: "http://dynamodb:8000", AWS_REGION: "eu-west-1" });
assert.equal(override.endpoint, "http://dynamodb:8000");
assert.equal(override.region, "eu-west-1");

for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "prod" }, { IS_LOCAL: "false" }]) {
  assert.equal(isLocalDynamoEnvironment(env), false);
  const config = getDynamoDBClientConfig({ ...env, DYNAMODB_ENDPOINT: "http://should-not-be-used:8000" });
  assert.equal(config.endpoint, undefined);
  assert.equal(config.credentials, undefined);
}
console.log("PASS: persistent local endpoint, overrides, and production AWS defaults");
