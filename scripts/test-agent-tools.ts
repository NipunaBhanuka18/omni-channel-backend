/** Exercise the HTTP contracts with a temporary library and no real DynamoDB or website requests. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../agents/utils/dynamo-client";
import { LocalSessionTokenService } from "../services/auth/local-session-token";

async function main() {
  process.env.NODE_ENV = "production"; // Suppress automatic local provisioning on import.
  const { createApp } = await import("../server");
  process.env.NODE_ENV = "test";
  process.env.IS_LOCAL = "true";
  delete process.env.OMNI_LLAMA_CLI;
  delete process.env.OMNI_PREVIEW_GGUF;
  const directory = mkdtempSync(join(tmpdir(), "agent-tools-test-"));
  const tokenService = new LocalSessionTokenService({ secret: "agent-tools-fixture-key-for-local-tests-only" });
  const company = (tenantId: string) => tokenService.issueToken({
    sub: tenantId, email: tenantId + "@example.test", name: tenantId, role: "company", tenantId,
  });
  const admin = company("acme");
  const other = company("second");
  const rows = new Map<string, Record<string, any>>();
  const send = docClient.send;
  (docClient as any).send = async (command: any) => {
    if (command instanceof PutCommand) {
      const row = command.input.Item!;
      rows.set(row.tenantId + "/" + row.agentId, row);
      return {};
    }
    if (command instanceof QueryCommand) {
      const tenant = command.input.ExpressionAttributeValues![":tenant"];
      return { Items: [...rows.values()].filter(row => row.tenantId === tenant) };
    }
    if (command instanceof GetCommand) {
      const { tenantId, agentId } = command.input.Key!;
      if (!agentId) return { Item: { tenantId, companySlug: tenantId, status: "active" } };
      return { Item: rows.get(tenantId + "/" + agentId) };
    }
    assert.ok(command instanceof UpdateCommand);
    const { tenantId, agentId } = command.input.Key!;
    const row = rows.get(tenantId + "/" + agentId);
    assert.ok(row);
    const values = command.input.ExpressionAttributeValues!;
    assert.deepEqual(values[":previous"], row.toolIds);
    row.toolIds = values[":ids"];
    return {};
  };

  const app = createApp({ dbPath: join(directory, "db.json"), tokenService });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api";
    async function call(method: string, path: string, status: number, token: string, body?: object) {
      const res = await fetch(base + path, {
        method,
        headers: {
          "Content-Type": "application/json", Origin: "http://localhost:5173",
          ...(token && { Authorization: "Bearer " + token }),
        },
        body: JSON.stringify(body),
      });
      const data = await res.json() as any;
      assert.equal(res.status, status, method + " " + path + ": " + JSON.stringify(data));
      return data;
    }

    const tools = "/dev/admin/tools";
    const agents = "/dev/admin/agents";
    await call("GET", tools, 401, "");
    await call("GET", tools, 401, "dev-token-staff");
    await call("POST", tools + "/import-website", 400, admin, { url: "https://127.0.0.1/" });
    const knowledge = {
      type: "knowledge", name: "returns", displayName: "Return policy", enabled: true,
      triggers: [], description: "", content: "Returns are accepted within 21 days of purchase.",
    };
    const kb = (await call("POST", tools, 201, admin, knowledge)).item;
    const web = (await call("POST", tools, 201, admin, {
      ...knowledge, type: "website", name: "delivery", displayName: "Delivery",
      url: "https://example.test/delivery", content: "Express delivery takes two working days.",
    })).item;
    const form = (await call("POST", tools, 201, admin, {
      type: "form", name: "callback", displayName: "Callback", triggers: ["contact me"], enabled: true,
      formSchema: { title: "Request contact", fields: [{ name: "email", label: "Email", type: "email", required: true }] },
    })).item;
    assert.equal((await call("GET", tools, 200, admin)).items.length, 3);
    assert.deepEqual((await call("GET", tools, 200, other)).items, []);
    await call("PUT", tools + "/" + kb.toolId, 404, other, kb);

    const draft = {
      displayName: "Acme", publicAgentKey: "helper", modelId: "test", enabledSubAgents: [],
      suggestedPrompts: [], toolIds: [kb.toolId],
    };
    await call("POST", agents, 400, other, draft);
    const created = (await call("POST", agents, 201, admin, draft)).item;
    const agent = agents + "/" + created.agentId;
    const preview = agent + "/local-preview";
    const answer = await call("POST", preview, 200, admin, { message: "Can I make returns?" });
    assert.equal(answer.source.displayName, kb.displayName);
    assert.match(answer.reply, /21 days/);
    const ids = [kb.toolId, web.toolId, form.toolId];
    const assignment = { toolIds: ids, previousToolIds: draft.toolIds };
    await call("PUT", agent + "/tools", 404, other, assignment);
    await call("PUT", agent + "/tools", 200, admin, assignment);
    await call("PUT", agent + "/tools", 409, admin, assignment);
    const source = await call("POST", preview, 200, admin, { message: "How long does express delivery take?" });
    assert.equal(source.source.url, web.url);
    assert.match(source.reply, /two working days/);
    const chat = await call("POST", preview, 200, admin, { message: "Please contact me" });
    assert.equal(chat.form.toolId, form.toolId);
    const submission = {
      toolId: form.toolId, updatedAt: chat.form.updatedAt, submissionId: randomUUID(),
      values: { email: "visitor@example.test" }, history: ["Earlier private chat"],
    };
    const responses = tools + "/" + form.toolId + "/submissions";
    await call("POST", agent + "/forms", 400, admin, { ...submission, values: { email: "invalid" } });
    const receipt = await call("POST", agent + "/forms", 200, admin, submission);
    assert.ok(receipt.id);
    assert.equal((await call("POST", agent + "/forms", 200, admin, submission)).id, receipt.id);
    const saved = (await call("GET", responses, 200, admin)).items;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].preview, true);
    assert.deepEqual(saved[0].values, submission.values);
    assert.ok(!JSON.stringify(saved).includes("Earlier private chat"));
    assert.deepEqual((await call("GET", responses, 200, other)).items, []);

    const hosted = { company: "acme", agent: "helper" };
    const question = { ...hosted, message: "Please contact me" };
    await call("POST", "/chat/answer", 404, "", question);
    const row = rows.get("acme/" + created.agentId)!;
    row.status = "PUBLISHED";
    const publicReply = await call("POST", "/chat/answer", 200, "", question);
    assert.equal(publicReply.form.toolId, form.toolId);
    await call("POST", "/chat/forms", 200, "", { ...hosted, ...submission });
    const entries = (await call("GET", responses, 200, admin)).items;
    assert.equal(entries.length, 2);
    assert.equal(entries[0].preview, false);
    row.status = "draft";
    await call("POST", "/chat/forms", 404, "", { ...hosted, ...submission });

    const disabled = (await call("PUT", tools + "/" + kb.toolId, 200, admin, { ...kb, enabled: false })).item;
    await call("PUT", tools + "/" + kb.toolId, 409, admin, kb);
    const noAnswer = await call("POST", preview, 200, admin, { message: "Can I make returns?" });
    assert.ok(!noAnswer.source && !noAnswer.reply.includes("21 days"));
    await call("PUT", agent + "/tools", 200, admin, { previousToolIds: ids, toolIds: [] });
    await call("POST", agent + "/forms", 404, admin, { ...submission, submissionId: randomUUID() });
    await call("DELETE", tools + "/" + kb.toolId, 200, admin, { updatedAt: disabled.updatedAt });
    assert.equal((await call("GET", tools, 200, admin)).items.length, 2);
    console.log("PASS: tenant tools, safe website imports, draft and published answers, validated form receipts and revocation.");
  } finally {
    docClient.send = send;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
