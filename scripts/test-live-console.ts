import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { LocalSessionTokenService } from "../services/auth/local-session-token";

async function main() {
  // Import without starting the development table provisioning task.
  process.env.NODE_ENV = "production";
  delete process.env.LIVE_CONSOLE_STORE_PATH;
  const { createApp } = await import("../server");
  process.env.NODE_ENV = "test";
  process.env.IS_LOCAL = "true";
  const dir = mkdtempSync(join(tmpdir(), "omni-console-"));
  const dbPath = join(dir, "db.json");
  writeFileSync(dbPath, JSON.stringify({ registrations: [{ status: "Approved", tenantId: "tenant-demo" }] }));
  const tokenService = new LocalSessionTokenService({ secret: "test-only-console-signing-key-123456789" });
  const staff = (tenantId: string, role: "company" | "live_agent" = "company") =>
    tokenService.issueToken({ sub: role, email: role + "@example.test", name: role, role, tenantId });
  const admin = staff("tenant-demo");
  const agent = staff("tenant-demo", "live_agent");
  const other = staff("other");
  const server = createApp({ dbPath, tokenService }).listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api";
    async function call(path: string, status: number, token?: string, body?: object, tenantId?: string) {
      const response = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: "Bearer " + token }),
          ...(tenantId && { "x-tenant-id": tenantId }),
        },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status, path + " returned " + response.status);
      return await response.json() as any;
    }
    const inbox = "/live-console";
    await call(inbox, 401);
    await call(inbox, 401, "dev-token-staff", undefined, "tenant-demo");
    await call(inbox, 401, "token-user-1");
    await call(inbox, 403, other, undefined, "tenant-demo");
    assert.deepEqual((await call(inbox, 200, agent)).sessions, []);

    const start = { agentId: "agent-123", customerName: "Demo", text: "Live agent please", messageId: randomUUID() };
    await call(inbox + "/preview", 403, agent, start);
    const preview = await call(inbox + "/preview", 201, admin, { ...start, history: ["Private AI history"] });
    const id = preview.session.id;
    assert.match(id, /^live-/);
    assert.equal(preview.session.customerName, "Demo (preview)");
    assert.equal((await call(inbox + "/preview", 200, admin, start)).session.id, id);
    const queue = await call(inbox, 200, agent);
    assert.equal(queue.sessions.length, 1);
    assert.deepEqual(queue.transcripts[id].map((message: any) => message.text), [start.text]);
    assert.deepEqual((await call(inbox, 200, other)).sessions, []);
    await call(inbox + "/" + id, 404, other);
    await call(inbox + "/" + id + "/resolve", 404, other, {});
    const reply = { text: "How can I help?", messageId: randomUUID() };
    const replyPath = inbox + "/" + id + "/reply";
    await call(replyPath, 200, agent, reply);
    await call(replyPath, 200, agent, reply);
    const updated = await call(inbox + "/" + id, 200, admin);
    assert.equal(updated.session.status, "ACTIVE");
    assert.equal(updated.messages.length, 2);
    assert.equal(updated.messages[1].sender, "agent");
    await call(inbox + "/" + id + "/message", 200, admin, { text: "Thanks", messageId: randomUUID() });
    await call(inbox + "/" + id + "/resolve", 200, agent, {});
    await call(replyPath, 409, agent, { ...reply, messageId: randomUUID() });

    const customer = { tenantId: "tenant-demo", customerName: "Visitor", text: "Hi", messageId: randomUUID() };
    const visitor = "visitor-" + randomUUID();
    await call("/live-chat", 404, visitor, { ...customer, tenantId: "unknown" });
    const chat = await call("/live-chat", 201, visitor, customer);
    const chatId = chat.session.id;
    assert.equal((await call("/live-chat", 200, visitor, customer)).session.id, chatId);
    const visitorPath = "/live-chat/" + chatId;
    await call(visitorPath, 401, admin);
    await call(visitorPath, 401, "visitor-" + randomUUID());
    await call("/live-chat/" + id, 401, visitor);
    await call(inbox, 401, visitor);
    await call(inbox + "/" + chatId + "/message", 403, admin, reply);
    await call(inbox + "/" + chatId + "/reply", 200, agent, reply);
    const received = await call(visitorPath, 200, visitor);
    assert.equal(received.messages[1].text, reply.text);
    await call(visitorPath + "/message", 200, visitor, { text: "Thanks", sender: "agent", messageId: randomUUID() });
    const refreshed = await call(inbox, 200, agent);
    assert.equal(refreshed.transcripts[chatId][2].sender, "customer");
    assert.ok(!JSON.stringify(refreshed).includes("visitorHash"));
    assert.ok(!readFileSync(dbPath + ".live-console.json", "utf8").includes(visitor));
    await call(inbox + "/" + chatId + "/resolve", 200, agent, {});
    await call(visitorPath + "/message", 409, visitor, { ...reply, messageId: randomUUID() });
    console.log("PASS: shared queue, preview privacy, signed staff access, tenant and visitor isolation, retries and resolution.");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
