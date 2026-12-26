const { docClient } = require("./agents/utils/dynamo-client");
const { ScanCommand, DeleteCommand } = require("@aws-sdk/lib-dynamodb");

async function check() {
  try {
    const res = await docClient.send(new ScanCommand({ TableName: "omni-channel-registrations" }));
    console.log("Found in omni-channel-registrations:", res.Items ? res.Items.length : 0);
    if (res.Items) {
      for (const item of res.Items) {
        console.log("- ID:", item.id, "Name:", item.companyName, "Email:", item.companyEmail);
      }
    }
  } catch (e) {
    console.log("Error registrations:", e.message);
  }

  try {
    const res = await docClient.send(new ScanCommand({ TableName: "omni-channel-tenants" }));
    console.log("Found in omni-channel-tenants:", res.Items ? res.Items.length : 0);
    if (res.Items) {
      for (const item of res.Items) {
        console.log("- TenantID:", item.tenantId, "Name:", item.companyName || item.name);
      }
    }
  } catch (e) {
    console.log("Error tenants:", e.message);
  }
}

check();

