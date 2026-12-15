/** Run an authenticated HTTP preview against an in-memory DynamoDB fixture. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../agents/utils/dynamo-client";
import { LocalSessionTokenService } from "../services/auth/local-session-token";

async function main() {
  process.env.NODE_ENV = "production"; // Import without seeding development tables.
  const { createApp } = await import("../server");
  process.env.NODE_ENV = "test";
  process.env.IS_LOCAL = "true";
  delete process.env.OMNI_LLAMA_CLI;
  delete process.env.OMNI_PREVIEW_GGUF;
  // Even an available cloud key must not turn a local preview into a billed call.
  process.env.AWS_BEARER_TOKEN_BEDROCK = "test-only-never-send";
  const request = globalThis.fetch.bind(globalThis);
  let outgoingRequests = 0;
  globalThis.fetch = async () => {
    outgoingRequests++;
    throw new Error("Unexpected outbound request from the preview");
  };
  const tokens = new LocalSessionTokenService({ secret: "agent-preview-test-secret-at-least-32-bytes" });
  const token = (tenantId: string) => tokens.issueToken({
    sub: tenantId, email: tenantId + "@example.test", name: tenantId, role: "company", tenantId,
  });
  const headers = (tenantId: string) => ({
    Authorization: "Bearer " + token(tenantId), Origin: "http://localhost:5173", "Content-Type": "application/json",
  });

  const rows = new Map<string, Record<string, any>>();
  rows.set("a/main-agent", { agentId: "main-agent", displayName: "Existing Assistant", modelId: "amazon.nova-lite-v1:0" });
  const oldSend = docClient.send;
  (docClient as any).send = async (command: any) => {
    if (command instanceof GetCommand) {
      const { tenantId, agentId } = command.input.Key!;
      return { Item: rows.get(tenantId + "/" + agentId) };
    }
    assert.ok(command instanceof PutCommand);
    const row = command.input.Item!;
    rows.set(row.tenantId + "/" + row.agentId, row);
    return {};
  };
  const server = createApp({ tokenService: tokens }).listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/dev/admin/agents";
    const post = (path: string, tenant: string, body: object) =>
      request(base + path, { method: "POST", headers: headers(tenant), body: JSON.stringify(body) });
    const newDraft = {
      displayName: "FAQ Test", modelId: "amazon.nova-lite-v1:0", welcomeMessage: "Hello from our test company!",
      enabledSubAgents: [], suggestedPrompts: [], toolIds: [],
      previewFaq: [{ question: "When are you open?", answer: "Saturdays from 10 until noon." }],
    };
    assert.equal((await post("", "a", { ...newDraft, previewFaq: [{ answer: "missing question" }] })).status, 400);
    const created = await post("", "a", newDraft);
    assert.equal(created.status, 201);
    const { item: { agentId } } = await created.json() as any;
    const path = "/" + agentId;
    const details = await request(base + path, { headers: headers("a") });
    assert.equal(details.status, 200);
    assert.equal((await details.json() as any).previewMode, "guided");
    for (const suffix of ["/local-preview", "/preview"]) {
      const response = await post(path + suffix, "a", { message: "Hello", modelId: "cloud-model", mode: "bedrock" });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { mode: "guided", reply: newDraft.welcomeMessage });
    }
    const faq = await post(path + "/local-preview", "a", { message: "When are you open?" });
    assert.equal((await faq.json() as any).reply, newDraft.previewFaq[0].answer);
    const original = await post("/main-agent/local-preview", "a", { message: "Hello" });
    assert.match((await original.json() as any).reply, /Existing Assistant/);
    assert.equal((await post(path + "/local-preview", "b", { message: "Hello" })).status, 404);
    assert.equal((await post(path + "/local-preview", "a", { message: " " })).status, 400);
    assert.equal((await request(base + path + "/local-preview", { method: "POST" })).status, 401);
    assert.equal(outgoingRequests, 0);
    console.log("PASS: existing and new drafts, company FAQ, tenant isolation, no outbound model requests even with a key.");
  } finally {
    globalThis.fetch = request;
    (docClient as any).send = oldSend;
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
