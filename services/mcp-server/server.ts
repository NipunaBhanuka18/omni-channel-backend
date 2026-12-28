import express from "express";
import { randomUUID } from "node:crypto";

// ============================================================================
// Local MCP (Model Context Protocol) server — JSON-RPC 2.0 over HTTP
// Standalone process, started with `npm run start:mcp`.
// Port: MCP_SERVER_PORT (default 3002). Endpoint: POST /mcp
// ============================================================================

const PORT = Number(process.env.MCP_SERVER_PORT) || 3002;
const app = express();
app.use(express.json());

// ---------------------------------------------------------------------------
// Tenant-scoped in-memory store (local demo state, never AWS)
// ---------------------------------------------------------------------------

type Ticket = {
  id: string;
  tenantId: string;
  title: string;
  status: "open" | "in_progress" | "resolved";
  createdAt: string;
  customerName?: string;
};

type KbEntry = {
  id: string;
  title: string;
  content: string;
  category: string;
};

const tickets = new Map<string, Map<string, Ticket>>();   // tenantId -> ticketId -> Ticket
const kb = new Map<string, KbEntry[]>();                  // tenantId -> entries

function tenantTickets(tenantId: string) {
  if (!tickets.has(tenantId)) tickets.set(tenantId, new Map());
  return tickets.get(tenantId)!;
}

function tenantKb(tenantId: string) {
  if (!kb.has(tenantId)) kb.set(tenantId, []);
  return kb.get(tenantId)!;
}

// Seed demo data for two tenants (slt, dialog)
function seed() {
  const slt = tenantTickets("slt");
  slt.set("TKT-1001", {
    id: "TKT-1001", tenantId: "slt", title: "Fiber connection slow",
    status: "resolved", createdAt: new Date().toISOString(), customerName: "Nimal Perera",
  });
  slt.set("TKT-1002", {
    id: "TKT-1002", tenantId: "slt", title: "Router LOS blinking red",
    status: "open", createdAt: new Date().toISOString(), customerName: "Kamala Silva",
  });

  const dialog = tenantTickets("dialog");
  dialog.set("TKT-2001", {
    id: "TKT-2001", tenantId: "dialog", title: "4G coverage issue",
    status: "in_progress", createdAt: new Date().toISOString(), customerName: "Sunil Raj",
  });

  const sltKb = tenantKb("slt");
  sltKb.push({
    id: "kb-1", title: "Router Troubleshooting",
    content: "Verify power LED is solid green. If LOS indicator is red, power-cycle the optical terminal for 30 seconds.",
    category: "technical",
  });
  sltKb.push({
    id: "kb-2", title: "Billing FAQ",
    content: "Pay via online portal or direct debit. Due date is the 15th of each month.",
    category: "billing",
  });

  const dialogKb = tenantKb("dialog");
  dialogKb.push({
    id: "kb-3", title: "4G APN Settings",
    content: "Set APN to dialog.lk for 4G connectivity. Username: web, Password: web.",
    category: "technical",
  });
}
seed();

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 helpers
// ---------------------------------------------------------------------------

function jsonrpcResult(id: any, result: any) {
  return { jsonrpc: "2.0", id, result };
}

function jsonrpcError(id: any, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// ---------------------------------------------------------------------------
// MCP tool definitions (matching tools/call schema)
// ---------------------------------------------------------------------------

const MCP_TOOLS = [
  {
    name: "get_ticket_status",
    description: "Look up the status of a support ticket by ID within the tenant's workspace.",
    inputSchema: {
      type: "object",
      properties: {
        ticketId: { type: "string", description: "Ticket ID (e.g., TKT-1001)" },
        tenantId: { type: "string", description: "Tenant/company ID" },
      },
      required: ["ticketId", "tenantId"],
    },
  },
  {
    name: "create_support_ticket",
    description: "Create a new support ticket and return the ticket ID.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Ticket title" },
        description: { type: "string", description: "Ticket description" },
        tenantId: { type: "string", description: "Tenant/company ID" },
        customerName: { type: "string", description: "Customer name" },
      },
      required: ["title", "description", "tenantId"],
    },
  },
  {
    name: "search_company_kb",
    description: "Search tenant-scoped knowledge base articles.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        tenantId: { type: "string", description: "Tenant/company ID" },
      },
      required: ["query", "tenantId"],
    },
  },
] as const;

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 endpoint: POST /mcp
// ---------------------------------------------------------------------------

app.post("/mcp", (_req, res) => {
  const { jsonrpc, id, method, params } = _req.body || {};

  if (jsonrpc !== "2.0") {
    return res.status(400).json(jsonrpcError(id, -32600, "Invalid Request"));
  }

  try {
    switch (method) {
      case "initialize":
        return res.json(jsonrpcResult(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "omni-channel-mcp", version: "1.0.0" },
        }));

      case "tools/list":
        return res.json(jsonrpcResult(id, { tools: MCP_TOOLS }));

      case "tools/call": {
        const { name: toolName, arguments: args } = params || {};
        const tenantId = args?.tenantId;
        if (!tenantId || typeof tenantId !== "string") {
          return res.status(400).json(jsonrpcError(id, -32602, "tenantId is required"));
        }

        let result: any;
        switch (toolName) {
          case "get_ticket_status": {
            const { ticketId } = args || {};
            const ticket = tenantTickets(tenantId).get(ticketId);
            if (!ticket) {
              return res.status(404).json(jsonrpcError(id, -32602, `Ticket '${ticketId}' not found for tenant '${tenantId}'`));
            }
            result = {
              ticketId: ticket.id,
              status: ticket.status,
              title: ticket.title,
              customerName: ticket.customerName,
              updatedAt: ticket.createdAt,
            };
            break;
          }

          case "create_support_ticket": {
            const { title, description, customerName } = args || {};
            const ticketId = `TKT-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4)}`;
            const ticket: Ticket = {
              id: ticketId, tenantId, title, status: "open",
              createdAt: new Date().toISOString(), customerName,
            };
            tenantTickets(tenantId).set(ticketId, ticket);
            result = { ticketId, status: "open", title, message: "Support ticket created successfully" };
            break;
          }

          case "search_company_kb": {
            const { query } = args || {};
            const entries = tenantKb(tenantId).filter((e) =>
              e.title.toLowerCase().includes((query || "").toLowerCase()) ||
              e.content.toLowerCase().includes((query || "").toLowerCase())
            );
            result = { entries, count: entries.length };
            break;
          }

          default:
            return res.status(404).json(jsonrpcError(id, -32601, `Method not found: ${toolName}`));
        }
        return res.json(jsonrpcResult(id, result));
      }

      default:
        return res.status(404).json(jsonrpcError(id, -32601, `Method not found: ${method}`));
    }
  } catch (err: any) {
    return res.status(500).json(jsonrpcError(id, -32603, err.message || "Internal error"));
  }
});

app.get("/mcp", (_req, res) => {
  res.json({ jsonrpc: "2.0", id: null, result: { status: "ok", server: "omni-channel-mcp" } });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🚀 MCP Server running at http://localhost:${PORT}/mcp`);
  });
}

export { app };
