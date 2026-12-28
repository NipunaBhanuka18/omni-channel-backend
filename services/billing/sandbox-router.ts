import express from "express";
import { BoundedRateLimiter, createRateLimitMiddleware } from "../auth/bounded-rate-limiter";
import { BillingError, SandboxLedger, sandboxReceipt } from "./sandbox-ledger";
import { checkoutFields, sandboxSettings, verifyNotification } from "./payhere-sandbox";

export function createSandboxBillingRouter(file: string, companyAuth: readonly express.RequestHandler[]) {
  const ledger = new SandboxLedger(file);
  const settings = sandboxSettings(process.env);
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  // Only the gateway notification can confirm a PayHere payment. Browser
  // return and cancel links only look up an existing order.
  router.post("/payhere/notify", express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 50 }), (req, res) => {
    if (!settings.config) return res.sendStatus(404);
    if (!req.is("application/x-www-form-urlencoded")) return res.sendStatus(415);
    ledger.notify(verifyNotification(settings.config, req.body || {}));
    return res.sendStatus(200);
  });

  router.use(...companyAuth);
  const limitOrders = createRateLimitMiddleware(new BoundedRateLimiter({ maxRequests: 20, windowMs: 60000 }), {
    keyGenerator: req => req.authorizedTenantId!,
  });

  router.get("/", (req, res) => {
    res.json(ledger.summary(req.authorizedTenantId!, settings.gateway));
  });

  router.post("/orders", limitOrders, (req, res) => {
    if (!req.is("application/json")) return res.sendStatus(415);
    if (settings.error) throw new BillingError(503, settings.error);
    const tenantId = req.authorizedTenantId!;
    const { plan, requestId, customer } = req.body || {};
    const { created, order, fields } = ledger.start(tenantId, settings.gateway, plan, requestId, pending =>
      settings.config ? checkoutFields(settings.config, pending, customer) : undefined);
    return res.status(created ? 201 : 200).json({ tenantId, order, fields });
  });

  router.get("/orders/:id", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    res.json({ tenantId, order: ledger.find(tenantId, req.params.id) });
  });

  router.get("/orders/:id/receipt", (req, res) => {
    const tenantId = req.authorizedTenantId!;
    const order = ledger.find(tenantId, req.params.id);
    const receipt = sandboxReceipt(tenantId, order);
    res.attachment("OmniAI-test-receipt-" + order.id + ".txt").type("text/plain").send(receipt);
  });

  router.post("/orders/:id/simulate", (req, res) => {
    if (settings.gateway !== "simulator") return res.sendStatus(404);
    const tenantId = req.authorizedTenantId!;
    const order = ledger.simulate(tenantId, req.params.id, req.body?.outcome);
    return res.json({ tenantId, order });
  });

  router.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof BillingError) return res.status(err.status).json({ error: err.message });
    return next(err);
  });
  return router;
}
