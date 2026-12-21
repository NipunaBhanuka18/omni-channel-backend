import express from "express";
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../../agents/utils/dynamo-client";
import { BoundedRateLimiter, createRateLimitMiddleware } from "../auth/bounded-rate-limiter";
import { resolveHostedChatConfig } from "../onboarding/chat-url-resolver";
import { importWebsite, WebsiteImportError } from "./website-import";
import { ToolLibrary, ToolError, connectedTools, validateSelection } from "./tool-library";
import { answerFromTools } from "./tool-answer";
import { offlineReply } from "./offline-preview";

// Express 4 does not forward rejected handler promises to error middleware.
export function asyncRoute(handle: (req: express.Request, res: express.Response) => Promise<unknown>): express.RequestHandler {
  return (req, res, next) => { void handle(req, res).catch(next); };
}

const agentIdPattern = /^(?:main-agent|agent-[a-zA-Z0-9-]{1,80})$/;

export function toolErrorHandler(error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) {
  if (error instanceof ToolError || error instanceof WebsiteImportError) {
    return res.status(error.status).json({ error: error.message });
  }
  return next(error);
}

async function loadAgent(tenantId: string, agentId: string, hosted = false) {
  if (!agentIdPattern.test(agentId)) throw new ToolError("Invalid agent ID.");
  const result = await docClient.send(new GetCommand({
    TableName: hosted ? process.env.AGENTS_TABLE || "omni-channel-agents" : "omni-channel-agents",
    Key: { tenantId, agentId },
    ConsistentRead: true,
  }));
  const agent = result.Item;
  if (!agent || (hosted && !["PUBLISHED", "ACTIVE"].includes(String(agent.status).toUpperCase()))) {
    throw new ToolError("Agent not found.", 404);
  }
  return agent;
}

export function createAgentToolRouter(library: ToolLibrary, admin: express.RequestHandler[]) {
  const router = express.Router();
  const importLimit = createRateLimitMiddleware(new BoundedRateLimiter({ maxRequests: 10, windowMs: 60000 }));
  const publicLimit = createRateLimitMiddleware(new BoundedRateLimiter({ maxRequests: 60, windowMs: 60000 }));
  const tools = "/dev/admin/tools";
  const agentPath = "/dev/admin/agents/:agentId";
  router.use([tools, agentPath + "/forms", agentPath + "/tools"], ...admin, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get(tools, (req, res) => {
    const tenantId = req.authorizedTenantId!;
    res.json({ tenantId, items: library.list(tenantId) });
  });
  router.post(tools + "/import-website", importLimit, asyncRoute(async (req, res) => {
    const page = await importWebsite(req.body?.url);
    res.json({ tenantId: req.authorizedTenantId, ...page });
  }));
  router.post(tools, (req, res) => {
    const tenantId = req.authorizedTenantId!;
    res.status(201).json({ tenantId, item: library.save(tenantId, req.body || {}) });
  });
  router.put(tools + "/:id", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    res.json({ tenantId, item: library.save(tenantId, req.body || {}, req.params.id) });
  });
  router.delete(tools + "/:id", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    library.remove(tenantId, req.params.id, req.body?.updatedAt);
    res.json({ tenantId });
  });
  router.get(tools + "/:id/submissions", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    res.json({ tenantId, items: library.responses(tenantId, req.params.id) });
  });

  router.put(agentPath + "/tools", asyncRoute(async (req, res) => {
    const tenantId = req.authorizedTenantId!;
    const agentId = req.params.agentId;
    const agent = await loadAgent(tenantId, agentId);
    const previous = Array.isArray(agent.toolIds) ? agent.toolIds : [];
    if (JSON.stringify(previous) !== JSON.stringify(req.body?.previousToolIds)) {
      throw new ToolError("Agent connections changed. Refresh the agents and try again.", 409);
    }
    const ids = req.body?.toolIds;
    validateSelection(library.list(tenantId), ids, previous);
    // Keep older, separately provisioned integrations intact.
    const toolIds = [...previous.filter((id: string) => !id.startsWith("resource-")), ...ids];
    if (toolIds.length > 25) throw new ToolError("An agent can have up to 25 tools.");
    if (!["DRAFT", "ACTIVE", "PUBLISHED"].includes(String(agent.status).toUpperCase())) {
      throw new ToolError("This agent cannot be configured.", 409);
    }
    try {
      await docClient.send(new UpdateCommand({
        TableName: "omni-channel-agents",
        Key: { tenantId, agentId },
        UpdateExpression: "SET toolIds = :ids, updatedAt = :now",
        ConditionExpression: "attribute_exists(agentId) AND #status = :status AND " +
          (agent.toolIds === undefined ? "attribute_not_exists(toolIds)" : "toolIds = :previous"),
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":ids": toolIds, ":now": new Date().toISOString(), ":status": agent.status,
          ...(agent.toolIds === undefined ? {} : { ":previous": agent.toolIds }),
        },
      }));
    } catch (error: any) {
      if (error.name === "ConditionalCheckFailedException") throw new ToolError("Agent changed. Refresh and try again.", 409);
      throw error;
    }
    return res.json({ tenantId, agentId, toolIds });
  }));

  router.post(agentPath + "/forms", asyncRoute(async (req, res) => {
    const tenantId = req.authorizedTenantId!;
    const agent = await loadAgent(tenantId, req.params.agentId);
    res.json({ tenantId, id: library.submit(tenantId, agent, req.body || {}, true) });
  }));

  // The public client only supplies the two URL slugs. Recheck publication and
  // tool membership on every operation rather than trusting a cached link.
  async function hostedAgent(body: any) {
    if (typeof body?.company !== "string" || !body.company.trim() || typeof body.agent !== "string" || !body.agent.trim()) {
      throw new ToolError("A company and agent link are required.");
    }
    const result = await resolveHostedChatConfig(body.company, body.agent);
    if (!result.ok) throw new ToolError(result.error, result.status);
    const { tenantId, agentId } = result.config;
    return { tenantId, agent: await loadAgent(tenantId, agentId, true) };
  }

  router.post("/chat/answer", publicLimit, asyncRoute(async (req, res) => {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message || message.length > 4000) throw new ToolError("Enter a message between 1 and 4000 characters.");
    const { tenantId, agent } = await hostedAgent(req.body);
    const tools = connectedTools(library.list(tenantId), agent.toolIds);
    const reply = answerFromTools(tools, message, req.body.toolId);
    res.json(reply || { reply: offlineReply({
      message, displayName: agent.displayName || agent.name, welcomeMessage: agent.welcomeMessage,
      suggestedPrompts: agent.suggestedPrompts, faq: agent.previewFaq,
    }) });
  }));
  router.post("/chat/forms", publicLimit, asyncRoute(async (req, res) => {
    const { tenantId, agent } = await hostedAgent(req.body);
    res.json({ id: library.submit(tenantId, agent, req.body, false) });
  }));
  return router;
}
