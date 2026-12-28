import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { extractBearerToken } from "../auth/local-session-token";
import { requireRole, requireTenantScope } from "../auth/local-auth-middleware";
import { BoundedRateLimiter, createRateLimitMiddleware } from "../auth/bounded-rate-limiter";

interface LiveMessage {
  id: string;
  sender: "customer" | "agent";
  text: string;
  timestamp: string;
}

interface LiveThread {
  session: {
    id: string;
    tenantId: string;
    customerName: string;
    channel: "web";
    status: "QUEUED" | "ACTIVE" | "RESOLVED";
    lastMessage: string;
    timestamp: string;
  };
  messages: LiveMessage[];
  visitorHash?: string;
  preview?: { owner: string; agentId: string };
}

interface RouterOptions {
  storePath: string;
  authenticate: express.RequestHandler;
  limitHandoffRequests: express.RequestHandler;
  tenantExists: (tenantId: string) => Promise<boolean>;
}

const safeId = /^[a-zA-Z0-9_-]{1,128}$/;
const tenantPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const visitorPattern = /^visitor-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function hashVisitor(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function readMessage(body: any, sender: LiveMessage["sender"]): LiveMessage | undefined {
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 4000 || typeof body.messageId !== "string" || !safeId.test(body.messageId)) return;
  return {
    id: body.messageId,
    sender,
    text,
    timestamp: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  };
}

function view({ session, messages }: LiveThread) {
  return { session, messages };
}

// The local API is a single Node process. Keep each read-modify-rename synchronous:
// no request can interleave a write or observe a partially written transcript.
export function createLiveConsoleRouter(options: RouterOptions) {
  const router = express.Router();
  const { storePath } = options;
  function read(): LiveThread[] {
    try {
      const stored = JSON.parse(readFileSync(storePath, "utf8"));
      if (!Array.isArray(stored)) throw new Error("Invalid live console store");
      return stored;
    } catch (error: any) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  function save(threads: LiveThread[]) {
    const temp = storePath + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(threads), { flag: "wx", mode: 0o600 });
      renameSync(temp, storePath);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* No file was created. */ }
      throw error;
    }
  }

  router.use(["/live-console", "/live-chat"], (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use("/live-console", options.authenticate, requireRole("company", "live_agent"), requireTenantScope());
  router.get("/live-console", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    const inbox = read().filter(thread => thread.session.tenantId === tenantId);
    res.json({
      tenantId,
      sessions: inbox.map(thread => thread.session),
      transcripts: Object.fromEntries(inbox.map(thread => [thread.session.id, thread.messages])),
    });
  });

  function start(req: express.Request, res: express.Response, tenantId: string, visitorToken?: string) {
    const message = readMessage(req.body, "customer");
    const name = typeof req.body?.customerName === "string" ? req.body.customerName.trim() : "";
    if (!message || !name || name.length > 160) {
      return res.status(400).json({ error: "Enter a valid name and message." });
    }
    const threads = read();
    const visitorHash = visitorToken ? hashVisitor(visitorToken) : undefined;
    const preview = visitorToken ? undefined : { owner: req.localAuth!.sub, agentId: req.body.agentId };
    const existing = threads.find(thread => thread.session.tenantId === tenantId &&
      thread.messages[0].id === message.id && thread.visitorHash === visitorHash &&
      thread.preview?.owner === preview?.owner && thread.preview?.agentId === preview?.agentId);
    if (existing) {
      if (existing.messages[0].text !== message.text) {
        return res.status(409).json({ error: "This message ID is already in use." });
      }
      return res.json({ ...view(existing), visitorToken });
    }
    const thread: LiveThread = {
      session: {
        id: "live-" + randomUUID(), tenantId, channel: "web", status: "QUEUED",
        customerName: preview ? name + " (preview)" : name,
        lastMessage: message.text, timestamp: message.timestamp,
      },
      messages: [message], visitorHash, preview,
    };
    save([thread, ...threads]);
    return res.status(201).json({ ...view(thread), visitorToken });
  }

  router.post("/live-console/preview", requireRole("company"), (req, res) => {
    if (typeof req.body?.agentId !== "string" || !safeId.test(req.body.agentId)) {
      return res.status(400).json({ error: "Invalid preview agent." });
    }
    return start(req, res, req.authorizedTenantId!);
  });

  router.post("/live-chat", options.limitHandoffRequests, async (req, res) => {
    const tenantId = req.body?.tenantId;
    if (typeof tenantId !== "string" || !tenantPattern.test(tenantId)) {
      return res.status(400).json({ error: "Invalid company." });
    }
    // A visitor may supply a fresh random capability so retrying a lost response
    // does not create a duplicate conversation. Message IDs alone never grant access.
    const token = req.headers.authorization === undefined
      ? "visitor-" + randomUUID()
      : extractBearerToken(req.headers.authorization);
    if (!token || !visitorPattern.test(token)) return res.status(401).json({ error: "Invalid visitor token." });
    if (!await options.tenantExists(tenantId)) return res.status(404).json({ error: "Company not found." });
    return start(req, res, tenantId, token);
  });

  function handleThread(action: "view" | "customer" | "agent" | "resolve"): express.RequestHandler {
    return (req, res) => {
      const threads = read();
      const thread = threads.find(item => item.session.id === req.params.id);
      if (req.localAuth) {
        if (!thread || thread.session.tenantId !== req.authorizedTenantId) {
          return res.status(404).json({ error: "Conversation not found." });
        }
        if (action === "customer" && thread.preview?.owner !== req.localAuth.sub) {
          return res.status(403).json({ error: "Only the preview creator may send customer messages." });
        }
      } else {
        const token = extractBearerToken(req.headers.authorization);
        if (!token || !visitorPattern.test(token) || thread?.visitorHash !== hashVisitor(token)) {
          return res.status(401).json({ error: "This visitor session is unavailable." });
        }
      }
      if (action === "view") return res.json(view(thread));
      if (action === "resolve") {
        thread.session.status = "RESOLVED";
      } else {
        const message = readMessage(req.body, action);
        if (!message) return res.status(400).json({ error: "Invalid message or message ID." });
        const prior = thread.messages.find(item => item.id === message.id);
        if (prior) {
          if (prior.text === message.text && prior.sender === message.sender) return res.json(view(thread));
          return res.status(409).json({ error: "This message ID is already in use." });
        }
        if (thread.session.status === "RESOLVED") {
          return res.status(409).json({ error: "This conversation is closed." });
        }
        thread.messages.push(message);
        thread.session.lastMessage = message.text;
        thread.session.timestamp = message.timestamp;
        if (action === "agent") thread.session.status = "ACTIVE";
      }
      save(threads);
      return res.json(view(thread));
    };
  }

  const limitVisitorReads = createRateLimitMiddleware(new BoundedRateLimiter({ maxRequests: 240, windowMs: 60_000 }));
  router.get("/live-chat/:id", limitVisitorReads, handleThread("view"));
  router.post("/live-chat/:id/message", options.limitHandoffRequests, handleThread("customer"));
  router.get("/live-console/:id", handleThread("view"));
  router.post("/live-console/:id/message", requireRole("company"), handleThread("customer"));
  router.post("/live-console/:id/reply", handleThread("agent"));
  router.post("/live-console/:id/resolve", handleThread("resolve"));
  return router;
}
