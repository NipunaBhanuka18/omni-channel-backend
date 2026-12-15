import type { DynamoDBClientConfig } from "@aws-sdk/client-dynamodb";

// Host-run development uses the file-backed DynamoDB Local service. A process
// inside a container must set DYNAMODB_ENDPOINT to an address it can reach.
export function isLocalDynamoEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = (env.NODE_ENV || "").trim().toLowerCase();
  return env.IS_LOCAL !== "false" && nodeEnv !== "production" && nodeEnv !== "prod";
}

export function getDynamoDBClientConfig(env: NodeJS.ProcessEnv = process.env): DynamoDBClientConfig {
  const region = env.AWS_REGION || "us-east-1";
  if (!isLocalDynamoEnvironment(env)) return { region };
  return {
    region,
    endpoint: env.DYNAMODB_ENDPOINT || "http://127.0.0.1:8000",
    // DynamoDB Local requires an alphanumeric access key; these are dummy values.
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  };
}
