import "server-only";
import { isSupabaseFeatureEnabled, readJsonSafe, supabaseRestRequest, supabaseRpc } from "@/lib/supabase/server";
import { AmeriaFailure, report, transport } from "./diagnostics";
import { checkoutId, pilot, type Order, type Purchase } from "./order";
import { bankStatus, initPayment, isPaymentId, lifetimeSeconds, normalizeId, paymentLink, uuidPattern } from "./vpos";

const scope = `source_channel=eq.telegram_bot&payment_provider=eq.ameria&tgid=eq.${pilot}`;
const fields = "id,id_payment,tgid,source_channel,payment_provider,status,created_time,processed_at,paid_at," +
  "sum,currency,lessons,course_name,format,tag,studio_slug,email,fi";

type DbStage = "client_lookup" | "reserve" | "bind" | "lookup" | "mark_paid" | "verify_credit";

async function db(stage: DbStage, path: string, method = "GET", body?: object, timeout = 5000) {
  return transport(stage, () => supabaseRestRequest(path, {
    method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    headers: { Prefer: "return=representation" },
  }));
}

async function one<T>(stage: DbStage, r: Response) {
  const rows = await readJsonSafe<T[]>(r);
  if (!r.ok) throw new AmeriaFailure(stage, "http_error");
  if (!Array.isArray(rows) || rows.length > 1) throw new AmeriaFailure(stage, "invalid_response");
  return rows[0] ?? null;
}

function isOurs(p: Purchase | null): p is Purchase {
  return !!p && checkoutId.test(p.id) && p.source_channel === "telegram_bot" &&
    p.payment_provider === "ameria" && String(p.tgid) === String(pilot);
}

async function existingClient(order: Order) {
  // Match process_paid_purchase's lookup order. Never register or link a client here.
  const byTelegram = await one<{ is_active: boolean }>("client_lookup",
    await db("client_lookup", `clients?select=is_active&tgid=eq.${pilot}&limit=2`));
  if (byTelegram) return byTelegram.is_active === true;
  const email = encodeURIComponent(order.email.replace(/[\\%_]/g, "\\$&"));
  const byEmail = await one<{ email: string; is_active: boolean }>("client_lookup",
    await db("client_lookup", `clients?select=email,is_active&email=ilike.${email}&limit=2`));
  return byEmail?.is_active === true && byEmail.email.toLowerCase() === order.email;
}

function matches(p: Purchase | null, order: Order): p is Purchase {
  return isOurs(p) && p.id === order.id && p.status === "Created" && !p.processed_at &&
    p.email === order.email && p.fi === order.fi && p.course_name === order.course_name &&
    p.tag === order.tag && p.format === order.format && p.studio_slug === order.studio_slug &&
    p.currency === order.currency && Number(p.sum) === order.sum && Number(p.lessons) === order.lessons;
}

export async function createOrder(order: Order) {
  if (!isSupabaseFeatureEnabled("purchases").ok) return report("create", "configuration");
  if (!await existingClient(order)) return report("client_lookup", "inactive_or_missing");
  const filter = `${scope}&id=eq.${order.id}`;
  // INSERT, never upsert. Only the winner of the primary key race may call InitPayment.
  const reservation = await db("reserve", `purchases?select=${fields}`, "POST", {
    ...order, status: "Created", created_time: new Date().toISOString(), id_payment: null,
  });
  let saved: Purchase | null;
  if (reservation.status === 409) {
    saved = await one<Purchase>("reserve", await db("reserve", `purchases?select=${fields}&${filter}`));
    // An unbound reservation could mean an ambiguous bank timeout. Do not retry InitPayment.
    if (!matches(saved, order)) return report("reserve", "order_conflict");
    if (!saved.id_payment) return report("reserve", "unbound");
    if (!(Date.parse(saved.created_time) + lifetimeSeconds * 1000 > Date.now())) return report("reserve", "expired");
  } else {
    const reserved = await one<Purchase>("reserve", reservation);
    if (!matches(reserved, order) || reserved.id_payment !== null) return report("reserve", "inconsistent_order");
    const id = await initPayment(order);
    saved = await one<Purchase>("bind", await db("bind",
      `purchases?select=${fields}&${filter}&status=eq.Created&processed_at=is.null&id_payment=is.null`,
      "PATCH", { id_payment: id }));
    if (!matches(saved, order) || saved.id_payment !== id) return report("bind", "inconsistent_order");
  }
  const paymentId = saved.id_payment;
  if (!isPaymentId(paymentId)) return report("bind", "invalid_payment_id");
  return { paymentId, paymentLink: paymentLink(paymentId, reservation.status === 409) };
}

export async function findOrder(paymentId: string, timeout = 5000, stage: "lookup" | "verify_credit" = "lookup") {
  // A configuration outage is retryable, not a terminal "not_found".
  if (!isSupabaseFeatureEnabled("purchases").ok) throw new AmeriaFailure(stage, "configuration");
  // Only UUIDs may differ in case on return. Reject ambiguous matches via one().
  const operator = uuidPattern.test(paymentId) ? "ilike" : "eq";
  const p = await one<Purchase>(stage, await db(stage,
    `purchases?select=${fields}&${scope}&id_payment=${operator}.${encodeURIComponent(paymentId)}&limit=2`,
    "GET", undefined, timeout));
  return isOurs(p) && isPaymentId(p.id_payment) && normalizeId(p.id_payment) === normalizeId(paymentId) ? p : null;
}

export async function checkOrder(paymentId: string) {
  const p = await findOrder(paymentId);
  if (!p?.id_payment || !["Created", "Paid"].includes(p.status)) {
    report("lookup", "not_found");
    return "not_found";
  }
  if (p.processed_at) {
    if (p.status === "Paid" && p.paid_at) return "paid";
    report("lookup", "inconsistent_order");
    return "unverified";
  }
  const status = await bankStatus(p);
  if (status !== "paid") return status;

  if (p.status === "Created") {
    // One conditional write: eligibility in the RPC must never see Paid without paid_at.
    const filter = `${scope}&id=eq.${p.id}&id_payment=eq.${encodeURIComponent(p.id_payment)}` +
      `&status=eq.Created&processed_at=is.null&sum=eq.${p.sum}&currency=eq.${p.currency}` +
      (p.paid_at ? "&paid_at=not.is.null" : "&paid_at=is.null");
    const changed = await one<Purchase>("mark_paid", await db("mark_paid", `purchases?select=${fields}&${filter}`, "PATCH", {
      status: "Paid", ...(!p.paid_at && { paid_at: new Date().toISOString() }),
    }));
    const current = changed ?? await findOrder(paymentId);
    if (!isOurs(current) || current.id !== p.id || current.id_payment !== p.id_payment ||
        current.status !== "Paid" || !current.paid_at ||
        current.sum !== p.sum || current.currency !== p.currency) {
      report("mark_paid", "inconsistent_order");
      return "unverified";
    }
    if (current.processed_at) return "paid";
  } else if (!p.paid_at) {
    report("mark_paid", "missing_paid_at");
    return "unverified";
  }

  const rpc = await transport("process_paid_purchase", () => supabaseRpc("process_paid_purchase", { p_purchase_id: p.id }));
  if (!rpc.ok || (await readJsonSafe<{ ok?: boolean }>(rpc))?.ok !== true) {
    report("process_paid_purchase", rpc.ok ? "rpc_rejected" : "http_error");
    return "unverified";
  }
  const saved = await findOrder(paymentId, 5000, "verify_credit");
  if (saved?.id === p.id && saved.status === "Paid" && saved.paid_at && saved.processed_at) return "paid";
  report("verify_credit", "not_processed");
  return "unverified";
}
