/** MCP integration test: JSON-RPC 2.0 server, tenant isolation, and AI-runtime tool invocation. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NODE_ENV = "test";
process.env.IS_LOCAL = "true";
delete process.env.OMNI_LLAMA_CLI;
delete process.env.OMNI_PREVIEW_GGUF;

const directory = mkdtempSync(join(tmpdir(), "mcp-integration-test-"));
process.env.DB_PATH = join(directory, "db.json");

const MCP_PORT = 3199; // test port, avoids colliding with dev :3002
process.env.MCP_SERVER_URL = `http://localhost:${MCP_PORT}/mcp`;

async function mcpRequest(method: string, params: any, id: any = 1): Promise<any> {
  const res = await fetch(`http://localhost:${MCP_PORT}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, `MCP ${method} HTTP status`);
  assert.equal(body.jsonrpc, "2.0", `MCP ${method} jsonrpc version`);
  assert.equal(body.id, id, `MCP ${method} id echo`);
  if ("error" in body) throw new Error(`MCP ${method} error: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function main() {
  const { createApp } = await import("../server");
  const { toolExecutor } = await import("../services/ai-runtime/tool-executor");
  const { DeterministicMockBedrockAdapter } = await import("../services/ai-runtime/bedrock-provider");
  const { app: mcpApp } = await import("../services/mcp-server/server");

  // Start the MCP server directly (same process, test port).
  const mcpServer = mcpApp.listen(MCP_PORT, "127.0.0.1");
  await new Promise<void>((resolve) => mcpServer.once("listening", resolve));

  try {
    // ------------------------------------------------------------------
    // 1. MCP initialize
    // ------------------------------------------------------------------
    const init = await mcpRequest("initialize", {}, 1);
    assert.equal(init.protocolVersion, "2024-11-05");
    assert.ok(init.capabilities);
    assert.ok(init.serverInfo);
    console.log("✅ MCP initialize");

    // ------------------------------------------------------------------
    // 2. MCP tools/list
    // ------------------------------------------------------------------
    const listed = await mcpRequest("tools/list", {}, 2);
    assert.ok(Array.isArray(listed.tools));
    const names = listed.tools.map((t: any) => t.name);
    assert.ok(names.includes("get_ticket_status"));
    assert.ok(names.includes("create_support_ticket"));
    assert.ok(names.includes("search_company_kb"));
    assert.equal(names.length, 3);
    console.log("✅ MCP tools/list");

    // ------------------------------------------------------------------
    // 3. MCP tools/call — get_ticket_status (tenant-scoped)
    // ------------------------------------------------------------------
    const ticket = await mcpRequest("tools/call", {
      name: "get_ticket_status",
      arguments: { ticketId: "TKT-1001", tenantId: "slt" },
    }, 3);
    assert.equal(ticket.ticketId, "TKT-1001");
    assert.ok(["open", "in_progress", "resolved"].includes(ticket.status));
    console.log("✅ MCP tools/call get_ticket_status (slt TKT-1001)");

    // ------------------------------------------------------------------
    // 4. Tenant isolation: Tenant A (dialog) cannot read Tenant B (slt) ticket
    // ------------------------------------------------------------------
    const isoRes = await fetch(`http://localhost:${MCP_PORT}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 4, method: "tools/call",
        params: { name: "get_ticket_status", arguments: { ticketId: "TKT-1001", tenantId: "dialog" } },
      }),
    });
    assert.equal(isoRes.status, 404, "Tenant isolation: cross-tenant ticket read returns 404");
    const isoBody = await isoRes.json();
    assert.ok(isoBody.error, "Tenant isolation: response contains JSON-RPC error");
    console.log("✅ Tenant isolation: dialog cannot read slt's TKT-1001");

    // ------------------------------------------------------------------
    // 5. MCP tools/call — create_support_ticket
    // ------------------------------------------------------------------
    const created = await mcpRequest("tools/call", {
      name: "create_support_ticket",
      arguments: {
        title: "Demo ticket",
        description: "Created by MCP integration test",
        tenantId: "slt",
        customerName: "Demo User",
      },
    }, 5);
    assert.ok(created.ticketId);
    assert.equal(created.status, "open");
    const newId = created.ticketId;
    const fetched = await mcpRequest("tools/call", {
      name: "get_ticket_status",
      arguments: { ticketId: newId, tenantId: "slt" },
    }, 6);
    assert.equal(fetched.ticketId, newId);
    assert.equal(fetched.status, "open");
    console.log(`✅ MCP tools/call create_support_ticket (${newId})`);

    // ------------------------------------------------------------------
    // 6. MCP tools/call — search_company_kb (tenant-scoped)
    // ------------------------------------------------------------------
    const kb = await mcpRequest("tools/call", {
      name: "search_company_kb",
      arguments: { query: "router", tenantId: "slt" },
    }, 7);
    assert.ok(Array.isArray(kb.entries));
    assert.ok(kb.count >= 1);
    assert.ok(kb.entries.some((e: any) => e.title.toLowerCase().includes("router")));
    // dialog tenant should NOT see slt's KB articles
    const dialogKb = await mcpRequest("tools/call", {
      name: "search_company_kb",
      arguments: { query: "router", tenantId: "dialog" },
    }, 8);
    assert.ok(dialogKb.entries.every((e: any) => !e.title.toLowerCase().includes("router")));
    console.log("✅ MCP tools/call search_company_kb (tenant-scoped)");

    // ------------------------------------------------------------------
    // 7. Backend AI runtime / tool-executor invokes an MCP tool
    //    (structured result with tenantId propagation)
    // ------------------------------------------------------------------
    const mcpTool = {
      name: "get_ticket_status",
      type: "mcp",
      description: "Look up ticket status",
      enabled: true,
      gatewayUrl: process.env.MCP_SERVER_URL,
      targetToolName: "get_ticket_status",
    };

    const agent = {
      tenantId: "slt",
      agentId: "agent-slt-mcp",
      displayName: "SLT MCP Agent",
      modelId: "anthropic.claude-3-sonnet-20240229-v1:0",
      status: "PUBLISHED",
      publicAgentKey: "slt-mcp",
      tools: [mcpTool],
    };

    const result = await toolExecutor.execute(agent, "get_ticket_status", { ticketId: "TKT-1001" }, "slt");
    assert.ok(result);
    assert.equal(result.ticketId, "TKT-1001");
    console.log("✅ Backend tool-executor invokes MCP tool with tenantId propagation");

    // ------------------------------------------------------------------
    // 8. MCP tool allowlist: disabled tool is rejected
    // ------------------------------------------------------------------
    const disabledTool = { ...mcpTool, enabled: false };
    const disabledAgent = { ...agent, tools: [disabledTool] };
    await assert.rejects(
      toolExecutor.execute(disabledAgent, "get_ticket_status", { ticketId: "TKT-1001" }, "slt"),
      /not enabled/
    );
    console.log("✅ MCP tool allowlist rejects disabled tool");

    // ------------------------------------------------------------------
    // 9. DeterministicMockBedrockAdapter returns toolEvents array
    // ------------------------------------------------------------------
    const mockRuntime = new DeterministicMockBedrockAdapter();
    const convo = await mockRuntime.converse(
      agent,
      "You are a helpful assistant.",
      [],
      "What is my ticket status?",
      toolExecutor
    );
    assert.ok(Array.isArray(convo.toolEvents));
    assert.ok(typeof convo.text === "string");
    console.log("✅ DeterministicMockBedrockAdapter returns structured toolEvents");

    console.log("\n🎉 All MCP integration tests passed.");
  } finally {
    mcpServer.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
