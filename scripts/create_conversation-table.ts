import { DynamoDBClient, CreateTableCommand } from "@aws-sdk/client-dynamodb";
import { getDynamoDBClientConfig } from "../shared/utils/dynamodb-config";

const client = new DynamoDBClient(getDynamoDBClientConfig());

const command = new CreateTableCommand({
  TableName: "omni-channel-conversations",
  KeySchema: [{ AttributeName: "conversationId", KeyType: "HASH" }],
  AttributeDefinitions: [
    { AttributeName: "conversationId", AttributeType: "S" },
  ],
  BillingMode: "PAY_PER_REQUEST",
});

async function createTable() {
  try {
    const response = await client.send(command);
    console.log(
      "✅ Table created successfully:",
      response.TableDescription?.TableName,
    );
  } catch (err: any) {
    if (err.name === "ResourceInUseException") {
      console.log("Table already exists. That's fine, moving on!");
    } else {
      console.error("❌ Error creating table:", err);
    }
  }
}

createTable();
