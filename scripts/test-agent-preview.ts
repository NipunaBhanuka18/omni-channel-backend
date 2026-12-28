import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

process.env.NODE_ENV = "test";
process.env.IS_LOCAL = "true";
process.env.ALLOW_MOCK_AUTH = "true";
process.env.ALLOW_MOCK_AWS = "true";
delete process.env.OMNI_LLAMA_CLI;
delete process.env.OMNI_PREVIEW_GGUF;
process.env.AWS_BEARER_TOKEN_BEDROCK = "test-only-never-send";

const tempDbPath = path.join(os.tmpdir(), `omni-preview-db-${Date.now()}.json`);
const realDbPath = path.join(__dirname, "..", "db.json");
fs.writeFileSync(tempDbPath, fs.readFileSync(realDbPath, "utf-8"));
process.env.DB_PATH = tempDbPath;
createApp({ dbPath: tempDbPath });

import { app, getLocalSessionTokenService, createApp } from "../server";

async function main() {
  const realFetch = globalThis.fetch.bind(globalThis);
  let outgoingExternalRequests = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (!url.startsWith("http://127.0.0.1:") && !url.startsWith("http://localhost:")) {
      outgoingExternalRequests++;
      throw new Error(`Unexpected outbound request from preview: ${url}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const tokens = getLocalSessionTokenService();
  const token = (tenantId: string) =>
    tokens.issueToken({
      sub: tenantId,
      email: `${tenantId}@example.test`,
      name: tenantId,
      role: "company",
      tenantId,
    });
  const headers = (tenantId: string) => ({
    Authorization: `Bearer ${token(tenantId)}`,
    Origin: "http://localhost:5173",
    "Content-Type": "application/json",
  });

  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dev/admin/agents`;
    const post = (p: string, tenant: string, body: object) =>
      realFetch(base + p, { method: "POST", headers: headers(tenant), body: JSON.stringify(body) });

    const newDraft = {
      displayName: "tenant-preview-a",
      modelId: "amazon.nova-lite-v1:0",
      welcomeMessage: "Hello from our test company!",
      enabledSubAgents: [],
      suggestedPrompts: ["When are you open?"],
      previewFaq: [{ question: "When are you open?", answer: "Saturdays from 10 until noon." }],
    };

    const badFaq = await post("", "tenant-preview-a", { ...newDraft, previewFaq: [{ answer: "missing question" }] });
    assert.equal(badFaq.status, 400);

    const created = await post("", "tenant-preview-a", newDraft);
    assert.equal(created.status, 201);
    const { item: { agentId } } = (await created.json()) as any;

    const details = await realFetch(`${base}/${agentId}`, { headers: headers("tenant-preview-a") });
    assert.equal(details.status, 200);
    assert.equal(((await details.json()) as any).previewMode, "guided");

    for (const suffix of ["/local-preview", "/preview"]) {
      const response = await post(`/${agentId}${suffix}`, "tenant-preview-a", {
        message: "Hello",
        modelId: "cloud-model",
        mode: "bedrock",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { mode: "guided", reply: newDraft.welcomeMessage });
    }

    const faq = await post(`/${agentId}/local-preview`, "tenant-preview-a", { message: "When are you open?" });
    assert.equal(((await faq.json()) as any).reply, newDraft.previewFaq[0].answer);

    // Cross-tenant isolation: tenant-preview-b cannot preview tenant-preview-a's agent
    assert.equal((await post(`/${agentId}/local-preview`, "tenant-preview-b", { message: "Hello" })).status, 404);
    assert.equal((await post(`/${agentId}/local-preview`, "tenant-preview-a", { message: "   " })).status, 400);
    assert.equal((await realFetch(`${base}/${agentId}/local-preview`, { method: "POST" })).status, 401);
    assert.equal(outgoingExternalRequests, 0);

    console.log("PASS: agent preview drafts, company FAQ, tenant isolation, no outbound cloud requests.");
  } finally {
    globalThis.fetch = realFetch;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
