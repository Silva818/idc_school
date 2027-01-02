import "server-only";
import { createHash } from "node:crypto";
import { AmeriaFailure, report, transport, type Reason } from "./diagnostics";
import type { Order, Purchase } from "./order";

const codes = { EUR: "978", USD: "840" };
export const lifetimeSeconds = 1200;

export function normalizeId(value: unknown) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!/^[A-Za-z0-9_.-]{6,80}$/.test(id)) return null;
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id.toUpperCase() : id;
}

function orderId(id: string) {
  const bytes = Buffer.from(id.replaceAll("-", ""), "hex");
  return createHash("sha256").update(bytes).digest().readUInt32BE(0) % 2_000_000_000 + 1;
}

function base(raw: string | undefined, originOnly = false, stage: "InitPayment" | "GetPaymentDetails" = "InitPayment") {
  const url = raw && URL.canParse(raw) ? new URL(raw) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (originOnly && url.pathname !== "/")) throw new AmeriaFailure(stage, "configuration");
  return url.href.replace(/\/+$/, "");
}

async function vpos(method: "InitPayment" | "GetPaymentDetails", fields: object) {
  const { AMERIA_CLIENT_ID: ClientID, AMERIA_USERNAME: Username, AMERIA_PASSWORD: Password } = process.env;
  if (!ClientID || !Username || !Password) throw new AmeriaFailure(method, "configuration");
  const url = `${base(process.env.AMERIA_VPOS_BASE, false, method)}/api/VPOS/${method}`;
  const r = await transport(method, () => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ClientID, Username, Password, ...fields }),
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000),
  }));
  const data: unknown = await r.json().catch(() => null);
  const result = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  if (!r.ok) throw new AmeriaFailure(method, "http_error", result?.ResponseCode);
  if (!result) throw new AmeriaFailure(method, "invalid_response");
  return result;
}

export async function initPayment(order: Order) {
  const data = await vpos("InitPayment", {
    Amount: order.sum, Currency: codes[order.currency], OrderID: orderId(order.id),
    Description: `I Do Calisthenics - ${order.course_name} - ${order.lessons} lessons`,
    BackURL: `${base(process.env.APP_BASE_URL, true)}/pay/ameria/return?locale=ru`,
    Opaque: JSON.stringify({
      tariffId: order.tag, courseName: order.course_name, currency: order.currency, locale: "ru",
    }),
    Timeout: lifetimeSeconds,
  });
  const id = normalizeId(data.PaymentID);
  if (data.ResponseCode !== 1 || !id) {
    const reason = data.ResponseCode == null ? "missing_ResponseCode" :
      data.ResponseCode !== 1 ? "init_rejected" : "invalid_payment_id";
    throw new AmeriaFailure("InitPayment", reason, data.ResponseCode);
  }
  return id;
}

export function paymentLink(id: string) {
  return `${base(process.env.AMERIA_VPOS_BASE)}/Payments/Pay?id=${encodeURIComponent(id)}&lang=ru`;
}

function cents(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value).trim());
  if (!match) return null;
  const result = Number(match[1] + (match[2] || "").padEnd(2, "0"));
  return Number.isSafeInteger(result) ? result : null;
}

// A hold, an incomplete response or an inconsistent identifier is never a deposit.
export async function bankStatus(p: Purchase) {
  const d = await vpos("GetPaymentDetails", { PaymentID: p.id_payment });
  const state = typeof d.PaymentState === "string" ? d.PaymentState.trim().toLowerCase() : "";
  const code = d.ResponseCode;
  const status = d.OrderStatus;
  const reject = (reason: Reason) => {
    report("GetPaymentDetails", reason, code);
    return reason === "declined" || reason === "refunded" || reason === "canceled" ? reason : "unverified";
  };
  if (state === "payment_declined" || status === 6 || status === "6" || code === "0999") return reject("declined");
  if (state === "payment_refunded" || status === 4 || status === "4") return reject("refunded");
  if (state === "payment_void" || status === 3 || status === "3") return reject("canceled");
  if (state === "payment_started" || status === 0 || status === "0" || code === "0-100" ||
      state === "payment_approved" || state === "payment_autoauthorized") return "pending";

  for (const field of ["ResponseCode", "PaymentState", "OrderStatus", "OrderID", "Currency",
    "Amount", "DepositedAmount", "RefundedAmount"] as const) {
    const value = d[field];
    if (value == null || (typeof value === "string" && !value.trim())) return reject(`missing_${field}`);
  }
  if (code !== "00") return reject("response_code");
  if ("RespCode" in d && d.RespCode !== code) return reject("conflicting_codes");
  if (state !== "payment_deposited") return reject("payment_state");
  if (status !== 2 && status !== "2") return reject("order_status");
  const expected = orderId(p.id);
  if (d.OrderID !== expected && d.OrderID !== String(expected)) return reject("order_id_mismatch");
  if ("PaymentID" in d && normalizeId(d.PaymentID) !== p.id_payment) return reject("payment_id_mismatch");
  if (!codes[p.currency] || d.Currency !== codes[p.currency]) return reject("currency_mismatch");
  const amount = cents(p.sum);
  if (!amount || cents(d.Amount) !== amount) return reject("amount_mismatch");
  if (cents(d.DepositedAmount) !== amount) return reject("deposit_mismatch");
  if (cents(d.RefundedAmount) !== 0) return reject("refund_mismatch");
  return "paid";
}
