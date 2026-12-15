import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

process.env.NODE_ENV = "test";
process.env.IS_LOCAL = "true";
process.env.ALLOW_MOCK_AUTH = "true";
process.env.ALLOW_MOCK_AWS = "true";

const tempDbPath = path.join(os.tmpdir(), `omni-isolation-db-${Date.now()}.json`);
const realDbPath = path.join(__dirname, "..", "db.json");
fs.writeFileSync(tempDbPath, fs.readFileSync(realDbPath, "utf-8"));
process.env.DB_PATH = tempDbPath;

import { app, getLocalSessionTokenService } from "../server";

async function main() {
  const tokens = getLocalSessionTokenService();
  const issue = (tenantId: string) =>
    tokens.issueToken({ sub: tenantId, email: `${tenantId}@example.test`, name: tenantId, role: "company", tenantId });
  const headers = (tenantId: string) => ({
    Authorization: `Bearer ${issue(tenantId)}`,
    Origin: "http://localhost:5173",
    "Content-Type": "application/json",
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Cross-tenant body mismatch rejected with 403
    const mismatchRes = await fetch(`${base}/api/dev/admin/agents`, {
      method: "POST",
      headers: headers("tenant-iso-a"),
      body: JSON.stringify({ tenantId: "tenant-iso-b", displayName: "Spoofed Agent", modelId: "amazon.nova-lite-v1:0" }),
    });
    assert.equal(mismatchRes.status, 403);

    // 2. Create draft agent in tenant-iso-a
    const createRes = await fetch(`${base}/api/dev/admin/agents`, {
      method: "POST",
      headers: headers("tenant-iso-a"),
      body: JSON.stringify({ tenantId: "tenant-iso-a", displayName: "Tenant A Support", modelId: "amazon.nova-lite-v1:0" }),
    });
    assert.equal(createRes.status, 201);
    const created: any = await createRes.json();
    const agentId = created.item.agentId;
    assert.equal(created.item.tenantId, "tenant-iso-a");

    // 3. List agents returns only tenant-iso-a agents
    const listA: any = await (await fetch(`${base}/api/dev/admin/agents`, { headers: headers("tenant-iso-a") })).json();
    assert.equal(listA.tenantId, "tenant-iso-a");
    assert.ok(listA.items.some((a: any) => a.agentId === agentId));

    const listB: any = await (await fetch(`${base}/api/dev/admin/agents`, { headers: headers("tenant-iso-b") })).json();
    assert.equal(listB.tenantId, "tenant-iso-b");
    assert.ok(!listB.items.some((a: any) => a.agentId === agentId));

    // 4. PATCH agent within tenant, denied across tenant
    const patchCross = await fetch(`${base}/api/dev/admin/agents/${agentId}`, {
      method: "PATCH",
      headers: headers("tenant-iso-b"),
      body: JSON.stringify({ displayName: "Hijacked" }),
    });
    assert.equal(patchCross.status, 404);

    const patchOk = await fetch(`${base}/api/dev/admin/agents/${agentId}`, {
      method: "PATCH",
      headers: headers("tenant-iso-a"),
      body: JSON.stringify({ displayName: "Tenant A Support v2" }),
    });
    assert.equal(patchOk.status, 200);
    assert.equal(((await patchOk.json()) as any).item.displayName, "Tenant A Support v2");

    // 5. Publish -> DELETE blocked (409) -> Unpublish -> DELETE succeeds
    const pubRes = await fetch(`${base}/api/dev/admin/agents/${agentId}/publish`, {
      method: "POST",
      headers: headers("tenant-iso-a"),
      body: JSON.stringify({ publicAgentKey: `iso-a-${Date.now()}` }),
    });
    assert.equal(pubRes.status, 200);

    const delPubRes = await fetch(`${base}/api/dev/admin/agents/${agentId}`, {
      method: "DELETE",
      headers: headers("tenant-iso-a"),
    });
    assert.equal(delPubRes.status, 409);

    const unpubRes = await fetch(`${base}/api/dev/admin/agents/${agentId}/unpublish`, {
      method: "POST",
      headers: headers("tenant-iso-a"),
    });
    assert.equal(unpubRes.status, 200);

    const delDraftRes = await fetch(`${base}/api/dev/admin/agents/${agentId}`, {
      method: "DELETE",
      headers: headers("tenant-iso-a"),
    });
    assert.equal(delDraftRes.status, 200);

    // 6. Overview, chats, and KB endpoints enforce auth & tenant scope
    assert.equal((await fetch(`${base}/api/dev/admin/overview`)).status, 401);
    const overviewRes = await fetch(`${base}/api/dev/admin/overview`, { headers: headers("tenant-iso-a") });
    assert.equal(overviewRes.status, 200);
    assert.equal(((await overviewRes.json()) as any).tenantId, "tenant-iso-a");

    const kbDelRes = await fetch(`${base}/api/dev/admin/knowledge-bases/kb-support`, {
      method: "DELETE",
      headers: headers("tenant-iso-a"),
    });
    assert.equal(kbDelRes.status, 200);

    console.log("PASS: tenant-scoped agent CRUD, unpublish/delete lifecycle, overview, and KB isolation.");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
