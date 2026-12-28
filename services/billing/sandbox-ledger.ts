import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

export class BillingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Keep the checkout's existing 15% demo fee. Compute in LKR cents.
function plan(id: string, name: string, days: number, subtotal: number) {
  const feeCents = Math.round(subtotal * 100 * 15 / 100);
  return { id, name, days, subtotal, fee: feeCents / 100, total: (subtotal * 100 + feeCents) / 100 };
}

export const plans = [
  plan("starter", "Starter", 7, 190),
  plan("business", "Business", 30, 4900),
  plan("enterprise", "Enterprise", 30, 10490),
];

export type PaymentStatus = "pending" | "paid" | "failed" | "cancelled" | "reversed";
export interface Order {
  id: string;
  plan: (typeof plans)[number];
  gateway: "simulator" | "payhere";
  status: PaymentStatus;
  createdAt: string;
  paymentId?: string;
  paidAt?: string;
  expiresAt?: string;
}

interface Entry {
  tenantId: string;
  requestId: string;
  order: Order;
}

// Read, validate and atomically replace in one synchronous request in the local
// API process. Subscription dates live on the paid order, never in a second write.
export class SandboxLedger {
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  private read(): Entry[] {
    try {
      const rows = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(rows)) throw new Error("Invalid sandbox ledger");
      return rows;
    } catch (error: any) {
      if (error.code === "ENOENT") return [];
      throw new BillingError(503, "Cannot read the sandbox payment history.");
    }
  }

  private save(rows: Entry[]) {
    const temp = this.file + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch { /* A failed create may leave no file. */ }
      throw new BillingError(503, "Cannot save the sandbox payment. Please retry.");
    }
  }

  summary(tenantId: string, gateway: Order["gateway"]) {
    const orders = this.read().filter(row => row.tenantId === tenantId).map(row => row.order);
    // A test simulation cannot act as a verified PayHere subscription.
    const latest = orders.find(order => order.gateway === gateway && order.paidAt);
    const active = latest?.status === "paid" && latest.expiresAt && Date.parse(latest.expiresAt) > Date.now() ? latest : null;
    return { tenantId, orders, active, plans, gateway };
  }

  find(tenantId: string, id: string) {
    const row = this.read().find(entry => entry.tenantId === tenantId && entry.order.id === id);
    if (!row) throw new BillingError(404, "Order not found for this company.");
    return row.order;
  }

  start(tenantId: string, gateway: Order["gateway"], planId: unknown, requestId: unknown, prepare: (order: Order) => object | undefined) {
    const selected = plans.find(item => item.id === planId);
    if (!selected || typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) {
      throw new BillingError(400, "Select a paid plan and supply a valid checkout request ID.");
    }
    const rows = this.read();
    const previous = rows.find(entry => entry.tenantId === tenantId && entry.requestId === requestId)?.order;
    if (previous && (previous.plan.id !== planId || previous.gateway !== gateway)) {
      throw new BillingError(409, "Checkout request already used for a different order.");
    }
    const order: Order = previous || {
      id: randomUUID(), plan: selected, gateway, status: "pending", createdAt: new Date().toISOString(),
    };
    const fields = order.status === "pending" ? prepare(order) : undefined;
    if (!previous) this.save([{ tenantId, requestId, order }, ...rows]);
    return { created: !previous, order, fields };
  }

  simulate(tenantId: string, id: string, outcome: unknown) {
    if (outcome !== "paid" && outcome !== "cancelled" && outcome !== "failed") {
      throw new BillingError(400, "Select a simulator outcome.");
    }
    const rows = this.read();
    const row = rows.find(entry => entry.tenantId === tenantId && entry.order.id === id);
    if (!row || row.order.gateway !== "simulator") throw new BillingError(404, "Test order not found.");
    if (row.order.status === outcome) return row.order;
    if (row.order.status !== "pending") throw new BillingError(409, "This test order is already complete.");
    return this.apply(rows, row.order, outcome, "SIM-" + id);
  }

  notify(event: { id: string; paymentId: string; amount: string; status: PaymentStatus }) {
    const rows = this.read();
    const order = rows.find(entry => entry.order.id === event.id)?.order;
    if (!order || order.gateway !== "payhere") throw new BillingError(404, "Sandbox order not found.");
    if (order.plan.total.toFixed(2) !== event.amount) throw new BillingError(400, "Incorrect payment total.");
    if (order.status === "reversed" || order.status === event.status) return;
    if (order.status === "paid" && event.status !== "reversed") return;
    if (order.status !== "pending" && event.status === "pending") return;
    if (order.status === "paid" && order.paymentId !== event.paymentId) {
      throw new BillingError(409, "Reversal does not match the payment.");
    }
    if (event.status === "paid" && rows.some(entry => entry.order.paymentId === event.paymentId && entry.order.id !== event.id)) {
      throw new BillingError(409, "Payment already recorded for another order.");
    }
    this.apply(rows, order, event.status, event.paymentId);
  }

  private apply(rows: Entry[], order: Order, status: PaymentStatus, paymentId: string) {
    order.status = status;
    order.paymentId = paymentId;
    if (status === "paid") {
      const now = Date.now();
      order.paidAt = new Date(now).toISOString();
      order.expiresAt = new Date(now + order.plan.days * 86_400_000).toISOString();
    }
    this.save(rows);
    return order;
  }
}

export function sandboxReceipt(tenantId: string, order: Order) {
  if (order.status !== "paid") throw new BillingError(409, "Receipts are only available for successful test payments.");
  return [
    "OmniAI | TEST RECEIPT - NO MONEY CHARGED",
    order.gateway === "payhere" ? "PayHere Sandbox" : "Local simulation (not processed by PayHere)",
    "Workspace: " + tenantId,
    "Order: " + order.id,
    "Payment: " + order.paymentId,
    "Confirmed (UTC): " + order.paidAt,
    "Plan: " + order.plan.name + " / " + order.plan.days + " days",
    "Expires (UTC): " + order.expiresAt,
    "Subtotal: LKR " + order.plan.subtotal.toFixed(2),
    "Demo fee (15%): LKR " + order.plan.fee.toFixed(2),
    "Total: LKR " + order.plan.total.toFixed(2),
    "",
  ].join("\r\n");
}
