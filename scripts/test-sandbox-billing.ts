/** Isolated HTTP checks: no merchant account, public callback, cloud service or real ledger. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSessionTokenService } from "../services/auth/local-session-token";

const tokenService = new LocalSessionTokenService({ secret: randomUUID() });
const company = (tenantId: string) => tokenService.issueToken({
  sub: tenantId, email: tenantId + "@example.test", name: tenantId, role: "company", tenantId,
});
const admin = company("demo");
const other = company("other");
const staff = tokenService.issueToken({
  sub: "agent", email: "agent@example.test", name: "Agent", role: "live_agent", tenantId: "demo",
});
const merchant = "1212345";
const secret = randomUUID();
const notifyUrl = "https://example.test/api/billing/payhere/notify";
const customer = {
  firstName: "Test", lastName: "Buyer", email: "buyer@example.test",
  phone: "0771234567", address: "1 Test Street", city: "Colombo",
};

// Independent fixture for PayHere's published checkout and notification formats.
const digest = (text: string) => createHash("md5").update(text).digest("hex").toUpperCase();
function notification(orderId: string, paymentId: string, status: string, amount = "5635.00", currency = "LKR") {
  return {
    merchant_id: merchant, order_id: orderId, payment_id: paymentId,
    payhere_amount: amount, payhere_currency: currency, status_code: status,
    md5sig: digest(merchant + orderId + amount + currency + status + digest(secret)),
  };
}

async function main() {
  // Import before enabling local mode so server startup never provisions tables.
  process.env.NODE_ENV = "production";
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PAYHERE_") || key === "LIVE_CONSOLE_STORE_PATH") delete process.env[key];
  }
  const { createApp } = await import("../server");
  process.env.NODE_ENV = "test";
  process.env.IS_LOCAL = "true";
  const directory = mkdtempSync(join(tmpdir(), "omni-billing-test-"));

  async function run(name: string, check: (base: string) => Promise<void>) {
    const dbPath = join(directory, name + ".json");
    const server = createApp({ dbPath, tokenService, cognitoVerifier: null }).listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      await check("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/billing");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  function client(base: string) {
    async function call(path: string, expected: number, body?: object, token = admin, tenant?: string) {
      const response = await fetch(base + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
          ...(token && { Authorization: "Bearer " + token }),
          ...(tenant && { "x-tenant-id": tenant }),
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.ok(!text.includes(secret) && !text.includes(digest(secret)), "Merchant secret leaked");
      assert.equal(response.status, expected, path + " returned " + response.status);
      return response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text;
    }
    async function notify(fields: Record<string, string>, expected = 200) {
      const response = await fetch(base + "/payhere/notify", {
        method: "POST", redirect: "error", body: new URLSearchParams(fields),
      });
      assert.equal(response.status, expected, "Notification returned " + response.status);
      assert.ok(!(await response.text()).includes(secret));
    }
    return { call, notify };
  }

  try {
    let paidId: string;
    await run("local", async base => {
      const { call } = client(base);
      for (const token of ["", "dev-token-staff", "token-user-1"]) await call("", 401, undefined, token);
      await call("", 403, undefined, staff);
      await call("", 403, undefined, other, "demo");
      const summary = await call("", 200);
      assert.equal(summary.gateway, "simulator");
      assert.equal(summary.active, null);
      assert.deepEqual(summary.orders, []);
      assert.deepEqual(summary.plans.map((plan: { total: number }) => plan.total), [218.50, 5635, 12063.50]);
      await call("/orders", 400, { plan: "not-a-plan", requestId: randomUUID() });
      const payload = { plan: "business", requestId: randomUUID() };
      const { order } = await call("/orders", 201, { ...payload, amount: 1, status: "paid", currency: "USD" });
      assert.equal(order.status, "pending");
      assert.equal(order.gateway, "simulator");
      assert.equal(order.plan.total, 5635);
      assert.equal((await call("/orders", 200, payload)).order.id, order.id);
      await call("/orders", 409, { ...payload, plan: "starter" });
      const path = "/orders/" + order.id;
      await call(path, 404, undefined, other);
      await call(path + "/simulate", 404, { outcome: "paid" }, other);
      await call(path + "/receipt", 409);
      for (const outcome of ["failed", "cancelled"]) {
        const failed = await call("/orders", 201, { plan: "starter", requestId: randomUUID() });
        const simulatePath = "/orders/" + failed.order.id + "/simulate";
        const result = await call(simulatePath, 200, { outcome });
        assert.equal(result.order.status, outcome);
        await call(simulatePath, 409, { outcome: "paid" });
        assert.equal((await call("", 200)).active, null);
      }
      const paid = (await call(path + "/simulate", 200, { outcome: "paid" })).order;
      assert.equal(paid.status, "paid");
      assert.equal(Date.parse(paid.expiresAt) - Date.parse(paid.paidAt), 30 * 86400000);
      assert.equal((await call(path + "/simulate", 200, { outcome: "paid" })).order.expiresAt, paid.expiresAt);
      assert.ok((await call(path + "/receipt", 200)).includes(order.id));
      await call(path + "/receipt", 404, undefined, other);
      assert.deepEqual((await call("", 200, undefined, other)).orders, []);
      paidId = paid.id;
    });
    await run("local", async base => {
      const summary = await client(base).call("", 200);
      assert.equal(summary.active.id, paidId);
      assert.equal(summary.orders.length, 3);
    });

    process.env.PAYHERE_SANDBOX_MERCHANT_ID = merchant;
    await run("local", async base => {
      const { call } = client(base);
      const summary = await call("", 200);
      assert.equal(summary.gateway, "payhere");
      assert.equal(summary.active, null, "Local simulations cannot create PayHere entitlements");
      await call("/orders", 503, { plan: "business", requestId: randomUUID(), customer });
    });
    Object.assign(process.env, {
      PAYHERE_SANDBOX_MERCHANT_ID: merchant,
      PAYHERE_SANDBOX_MERCHANT_SECRET: secret,
      PAYHERE_SANDBOX_NOTIFY_URL: notifyUrl,
      PAYHERE_SANDBOX_APP_ORIGIN: "http://localhost:5173",
    });
    await run("payhere", async base => {
      const { call, notify } = client(base);
      assert.equal((await call("", 200)).gateway, "payhere");
      const payload = { plan: "business", requestId: randomUUID(), customer };
      await call("/orders", 400, { ...payload, customer: { ...customer, email: "invalid" } });
      assert.deepEqual((await call("", 200)).orders, []);
      const { order, fields } = await call("/orders", 201, { ...payload, amount: "0.01", merchant_id: "1234567" });
      assert.equal(order.gateway, "payhere");
      assert.equal(fields.merchant_id, merchant);
      assert.equal(fields.order_id, order.id);
      assert.equal(fields.amount, "5635.00");
      assert.equal(fields.currency, "LKR");
      assert.equal(fields.notify_url, notifyUrl);
      assert.equal(fields.hash, digest(merchant + order.id + "5635.00LKR" + digest(secret)));
      assert.equal(new URL(fields.return_url).searchParams.get("order"), order.id);
      assert.equal(new URL(fields.cancel_url).searchParams.get("order"), order.id);
      const path = "/orders/" + order.id;
      await call(path + "/simulate", 404, { outcome: "paid" });
      const success = notification(order.id, "320000001", "2");
      await notify({ ...success, md5sig: "0".repeat(32) }, 403);
      await notify({ ...success, merchant_id: "1234567" }, 400);
      await notify(notification(order.id, success.payment_id, "2", "0.01"), 400);
      await notify(notification(order.id, success.payment_id, "2", "5635.00", "USD"), 400);
      await notify(notification(order.id, success.payment_id, "0"));
      assert.equal((await call(path, 200)).order.status, "pending");
      assert.equal((await call("", 200)).active, null);
      await notify(success);
      const paid = (await call(path, 200)).order;
      assert.equal(paid.status, "paid");
      assert.equal(paid.paymentId, success.payment_id);
      await notify(success);
      await notify(notification(order.id, success.payment_id, "0"));
      assert.equal((await call("", 200)).active.expiresAt, paid.expiresAt);
      assert.ok((await call(path + "/receipt", 200)).includes(order.id));
      await notify(notification(order.id, "320000002", "-3"), 409);
      await notify(notification(order.id, success.payment_id, "-3"));
      await notify(success); // A delayed success must not reactivate a reversed payment.
      assert.equal((await call(path, 200)).order.status, "reversed");
      await call(path + "/receipt", 409);
      assert.equal((await call("", 200)).active, null);
      for (const [code, outcome] of [["-1", "cancelled"], ["-2", "failed"]]) {
        const next = await call("/orders", 201, { ...payload, requestId: randomUUID() });
        await notify(notification(next.order.id, "32000000" + code.slice(1) + "0", code));
        assert.equal((await call("/orders/" + next.order.id, 200)).order.status, outcome);
      }
      assert.equal((await call("", 200)).active, null);
    });
    console.log("PASS: sandbox billing, signed PayHere fixtures, tenant isolation, retries, receipts and reversals.");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
