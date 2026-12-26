import { createHash, timingSafeEqual } from "node:crypto";
import { BillingError, type Order, type PaymentStatus } from "./sandbox-ledger";

type SandboxConfig = {
  merchantId: string;
  secret: string;
  notifyUrl: string;
  appOrigin: string;
};

function validUrl(value: string, allowLocal = false) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search) return false;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (loopback) return allowLocal && ["http:", "https:"].includes(url.protocol);
  return url.protocol === "https:";
}

export function sandboxSettings(env: NodeJS.ProcessEnv) {
  const merchantId = env.PAYHERE_SANDBOX_MERCHANT_ID?.trim() || "";
  const secret = env.PAYHERE_SANDBOX_MERCHANT_SECRET?.trim() || "";
  const notifyUrl = env.PAYHERE_SANDBOX_NOTIFY_URL?.trim() || "";
  const origin = env.PAYHERE_SANDBOX_APP_ORIGIN?.trim();
  if (!merchantId && !secret && !notifyUrl && !origin) return { gateway: "simulator" as const };
  const appOrigin = origin || "http://localhost:5173";
  if (!/^\d{5,20}$/.test(merchantId) || !secret || !validUrl(notifyUrl) ||
      !validUrl(appOrigin, true) || new URL(appOrigin).pathname !== "/") {
    return { gateway: "payhere" as const, error: "PayHere Sandbox setup is incomplete. Check the sandbox merchant ID, secret, public HTTPS notification URL and app origin." };
  }
  return { gateway: "payhere" as const, config: { merchantId, secret, notifyUrl, appOrigin: new URL(appOrigin).origin } };
}

// PayHere Checkout API requires its uppercase MD5 checksum on the server.
// The merchant secret and its intermediate digest never go to the browser.
function checksum(value: string) {
  return createHash("md5").update(value, "utf8").digest("hex").toUpperCase();
}

function field(value: unknown, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new BillingError(400, "Please check all billing details.");
  }
  return value.trim();
}

export function checkoutFields(config: SandboxConfig, order: Order, customer: unknown) {
  if (!customer || typeof customer !== "object" || Array.isArray(customer)) {
    throw new BillingError(400, "Billing details are required for PayHere Sandbox.");
  }
  const details = customer as Record<string, unknown>;
  const email = field(details.email, 254);
  const phone = field(details.phone, 25).replace(/[ -]/g, "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\+?\d{7,15}$/.test(phone)) {
    throw new BillingError(400, "Enter a valid email address and phone number.");
  }
  const amount = order.plan.total.toFixed(2);
  const returnUrl = config.appOrigin + "/checkout/success?order=" + encodeURIComponent(order.id);
  return {
    merchant_id: config.merchantId,
    order_id: order.id,
    items: "OmniAI " + order.plan.name + " - " + order.plan.days + " days (sandbox)",
    currency: "LKR",
    amount,
    return_url: returnUrl,
    cancel_url: returnUrl + "&cancelled=1",
    notify_url: config.notifyUrl,
    first_name: field(details.firstName, 80),
    last_name: field(details.lastName, 80),
    address: field(details.address, 200),
    city: field(details.city, 80),
    country: "Sri Lanka",
    email,
    phone,
    hash: checksum(config.merchantId + order.id + amount + "LKR" + checksum(config.secret)),
  };
}

const paymentStates = new Map<string, PaymentStatus>([
  ["2", "paid"], ["0", "pending"], ["-1", "cancelled"], ["-2", "failed"], ["-3", "reversed"],
]);

export function verifyNotification(config: SandboxConfig, body: Record<string, unknown>) {
  const { merchant_id, order_id, payment_id, payhere_amount, payhere_currency, status_code, md5sig } = body;
  const status = typeof status_code === "string" && paymentStates.get(status_code);
  if (merchant_id !== config.merchantId || payhere_currency !== "LKR" || !status ||
      typeof order_id !== "string" || !/^[a-f0-9-]{36}$/.test(order_id) ||
      typeof payhere_amount !== "string" || !/^\d{1,10}\.\d{2}$/.test(payhere_amount) ||
      typeof payment_id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(payment_id)) {
    throw new BillingError(400, "Invalid sandbox payment notification.");
  }
  const signature = checksum(merchant_id + order_id + payhere_amount + payhere_currency + status_code + checksum(config.secret));
  if (typeof md5sig !== "string" || !/^[0-9a-f]{32}$/i.test(md5sig) ||
      !timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(md5sig, "hex"))) {
    throw new BillingError(403, "Invalid sandbox payment signature.");
  }
  return { id: order_id, paymentId: payment_id, amount: payhere_amount, status };
}
