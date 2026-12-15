/** Isolated HTTP tests; no real DynamoDB resources are touched. */
import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../agents/utils/dynamo-client";
import { LocalSessionTokenService } from "../services/auth/local-session-token";

async function main() {
  // Importing server.ts provisions baseline tenants in local mode. Suppress
  // that module-level side effect before installing the isolated DB mock.
  process.env.NODE_ENV = "production";
  const { createApp } = await import("../server");
  process.env.NODE_ENV = "test";
  process.env.IS_LOCAL = "true";
  const tokens = new LocalSessionTokenService({ secret: "agent-record-test-secret-at-least-32-bytes" });
  const issue = (tenantId: string) => tokens.issueToken({ sub: tenantId, email: `${tenantId}@example.test`, name: tenantId, role: "company", tenantId });
  const rows: Record<string, any>[] = [
    { tenantId: "tenant-a", agentId: "main-agent", name: "Tenant A agent", status: "active" },
    { tenantId: "tenant-b", agentId: "main-agent", name: "Tenant B agent", status: "active" },
  ];
  const originalSend = docClient.send;
  let available = true;
  (docClient as any).send = async (command: any) => {
    if (!available) throw new Error("test storage unavailable");
    if (command instanceof QueryCommand) return { Items: rows.filter(row => row.tenantId === command.input.ExpressionAttributeValues![":tenant"]) };
    if (command instanceof GetCommand) return { Item: rows.find(row => row.tenantId === command.input.Key!.tenantId && row.agentId === command.input.Key!.agentId) };
    if (command instanceof PutCommand) { rows.push(command.input.Item!); return {}; }
    throw new Error("Unexpected command in isolated test");
  };
  const server = createApp({ tokenService: tokens }).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dev/admin/agents`;
  const headers = { Authorization: `Bearer ${issue("tenant-a")}`, Origin: "http://localhost:5173", "Content-Type": "application/json" };
  try {
    let response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    let data: any = await response.json();
    assert.deepEqual(data.items.map((item: any) => item.displayName), ["Tenant A agent"]);
    assert.equal(data.tenantId, "tenant-a");
    assert.equal(data.items[0].deploymentStatus, "UNKNOWN");

    const body = { tenantId: "tenant-b", displayName: "New agent", modelId: "example-model", enabledSubAgents: [], toolIds: [], suggestedPrompts: [] };
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 403);
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...body, tenantId: "tenant-a" }) });
    assert.equal(response.status, 201);
    data = await response.json();
    assert.equal(data.item.tenantId, "tenant-a");
    assert.equal(data.item.status, "draft");
    assert.equal(data.item.deploymentStatus, "NOT_DEPLOYED");

    response = await fetch(url, { headers: { ...headers, Authorization: `Bearer ${issue("tenant-b")}` } });
    data = await response.json();
    assert.deepEqual(data.items.map((item: any) => item.displayName), ["Tenant B agent"]);
    response = await fetch(url, { headers: { ...headers, Origin: "http://example.test" } });
    assert.equal(response.status, 404);
    response = await fetch(url, { headers: { Origin: "http://localhost:5173" } });
    assert.equal(response.status, 401);

    available = false;
    response = await fetch(url, { headers });
    assert.equal(response.status, 503);
    const count = rows.length;
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...body, tenantId: "tenant-a" }) });
    assert.equal(response.status, 503);
    assert.equal(rows.length, count);
    console.log("PASS: tenant-scoped agent records, local origin, and storage failures");
  } finally {
    (docClient as any).send = originalSend;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
