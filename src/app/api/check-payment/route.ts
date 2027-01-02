// src/app/api/check-payment/route.ts
import { NextResponse } from "next/server";
import {
  isTelegramAmeriaPayment,
  markPurchasePaidAndProcess,
  type PurchaseDetails,
} from "@/lib/supabase/purchases";

function logStage(
  stage: "telegram_send" | "supabase_mark_paid",
  outcome: "ok" | "skip" | "error",
  data: Record<string, unknown>
) {
  const method = outcome === "error" ? "warn" : "info";
  console[method](`[check-payment:${stage}] ${outcome}`, data);
}

/* ---------------- TELEGRAM HELPERS ---------------- */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID_RAW = process.env.TELEGRAM_CHAT_ID;
const TELEGRAM_CHAT_ID = TELEGRAM_CHAT_ID_RAW ? Number(TELEGRAM_CHAT_ID_RAW) : NaN;


function escapeTgHtml(s: string) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatPurchaseDate(d: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

function currencySymbol(currencyRaw: string) {
  const c = String(currencyRaw || "").trim().toUpperCase();
  if (c === "USD") return "$";
  if (c === "EUR") return "€";
  if (c === "AMD") return "֏";
  return c || "";
}

function formatMoney(valueRaw: any, currencyRaw: string) {
  const n = Number(valueRaw);
  const value = Number.isFinite(n) ? n : 0;
  const symbol = currencySymbol(currencyRaw);
  const pretty = Number.isInteger(value)
    ? value.toLocaleString("ru-RU")
    : value.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  return `${pretty}${symbol}`;
}

function telegramTariff(purchase: NonNullable<PurchaseDetails["purchase"]>) {
  const ru = purchase.locale === "ru";
  const label = purchase.tariff_label?.trim();
  const tag = purchase.tag;
  if (tag === "gift_certificate") return ru ? "Подарочный сертификат" : "Gift Certificate";
  if (label === "online_test" || tag === "online_test") {
    return ru ? "Тест силы (1 тренировка)" : "Strength test (1 session)";
  }
  const name = label && label !== tag ? label : "";
  if (tag === "short12" || tag === "long12") {
    const weeks = tag === "short12" ? (ru ? "4 недели" : "4 weeks") : (ru ? "8 недель" : "8 weeks");
    return `${name || (ru ? "12 тренировок" : "12 workouts")} (${weeks})`;
  }
  if (name) return name;
  if (tag === "short1") return ru ? "1 тренировка" : "1 session";
  if (tag === "long36") return ru ? "36 тренировок" : "36 workouts";
  return "—";
}

function normalizePhone(phoneRaw: string) {
  const src = String(phoneRaw || "").trim();
  const hasPlus = src.startsWith("+");
  const digits = src.replace(/\D/g, "");
  if (!digits) return "";
  return `${hasPlus ? "+" : "+"}${digits}`;
}

async function sendTelegramMessage(text: string) {
  if (!TELEGRAM_BOT_TOKEN || !Number.isFinite(TELEGRAM_CHAT_ID)) {
    console.warn("⚠️ Telegram config missing");
    return { ok: false as const, reason: "env_missing" as const };
  }

  const r = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      cache: "no-store",
    }
  );

  if (!r.ok) {
    const msg = await r.text();
    console.error("Telegram error", msg);
    return { ok: false as const, reason: "send_failed" as const, msg };
  }

  return { ok: true as const };
}

/* ---------------- AMERIA ---------------- */

async function getAmeriaPaymentDetails(paymentId: string) {
  const base = process.env.AMERIA_VPOS_BASE?.replace(/\/+$/, "");
  const ClientID = process.env.AMERIA_CLIENT_ID;
  const Username = process.env.AMERIA_USERNAME;
  const Password = process.env.AMERIA_PASSWORD;

  if (!base || !ClientID || !Username || !Password) {
    throw new Error("Ameria env vars missing");
  }

  const url = `${base}/api/VPOS/GetPaymentDetails`;

  const body = {
    ClientID,
    Username,
    Password,
    PaymentID: paymentId,
  };

  console.log("📡 Ameria GetPaymentDetails:", { url, paymentId });

  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  const text = await r.text();

  if (!r.ok) {
    throw new Error(`Ameria GetPaymentDetails http error: ${text}`);
  }

  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Ameria GetPaymentDetails bad json: ${text}`);
  }

  return data;
}

function isPaidAmeria(details: any): boolean {
  const rc = String(details?.ResponseCode ?? "").trim();
  const state = String(details?.PaymentState ?? "").toLowerCase();
  const orderStatus = String(details?.OrderStatus ?? "").trim();

  if (rc === "00") return true;
  if (state.includes("deposited")) return true;
  if (orderStatus === "2") return true;

  return false;
}

function ameriaStatus(details: any): {
  status: "paid" | "pending" | "declined" | "canceled" | "refunded" | "error";
  reason?: string;
  code?: string;
  paymentState?: string;
  orderStatus?: string;
} {
  const responseCode = String(details?.ResponseCode ?? "").trim();
  const paymentState = String(details?.PaymentState ?? "").trim().toLowerCase();
  const orderStatus = String(details?.OrderStatus ?? "").trim();

  if (responseCode === "00") {
    return { status: "paid", code: responseCode, paymentState, orderStatus };
  }
  if (paymentState.includes("deposited") || orderStatus === "2") {
    return { status: "paid", code: responseCode, paymentState, orderStatus };
  }

  if (paymentState.includes("refunded")) {
    return { status: "refunded", code: responseCode, paymentState, orderStatus };
  }
  if (paymentState.includes("void")) {
    return { status: "canceled", code: responseCode, paymentState, orderStatus };
  }
  if (paymentState.includes("declined")) {
    return {
      status: "declined",
      code: responseCode,
      paymentState,
      orderStatus,
      reason:
        details?.ResponseMessage ||
        details?.RespCode ||
        details?.ErrorMessage,
    };
  }

  if (paymentState.includes("started") || orderStatus === "0") {
    return { status: "pending", code: responseCode, paymentState, orderStatus };
  }

  return {
    status: "error",
    code: responseCode,
    paymentState,
    orderStatus,
    reason:
      details?.ResponseMessage ||
      details?.RespCode ||
      details?.ErrorMessage,
  };
}

/* ---------------- API ---------------- */

function botPurchaseResponse() {
  return NextResponse.json({ ok: false, paid: false, status: "error" }, { status: 409 });
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const paymentIdRaw = String(body?.paymentId ?? "");
    const paymentId = paymentIdRaw.trim().toUpperCase();
    const paymentIdNorm = paymentId.toLowerCase();

    if (!paymentId) {
      console.warn("⚠️ paymentId missing");
      return NextResponse.json({ error: "paymentId required" }, { status: 400 });
    }

    if (!/^[A-Za-z0-9\-_.]{6,80}$/.test(paymentId)) {
      return NextResponse.json(
        { error: "invalid paymentId format" },
        { status: 400 }
      );
    }

    if (await isTelegramAmeriaPayment(paymentId)) return botPurchaseResponse();
    const details = await getAmeriaPaymentDetails(paymentId);
    const paid = isPaidAmeria(details);
    const bank = ameriaStatus(details);

    const baseResponse: any = {
      ok: true,
      paid,
      status: bank.status,
      bank,
      diagnostics: {
        paymentIdRaw,
        paymentId,
        paymentIdNorm,
      },
    };

    if (!paid) return NextResponse.json(baseResponse);

    const purchaseDetails: PurchaseDetails = {};
    const supabaseResult = await markPurchasePaidAndProcess(paymentId, purchaseDetails);
    if (supabaseResult.reason === "bot_purchase") return botPurchaseResponse();
    logStage("supabase_mark_paid", supabaseResult.ok ? "ok" : "error", {
      paymentId,
      reason: supabaseResult.reason ?? supabaseResult.skipped,
    });

    const { purchase, firstPaid } = purchaseDetails;
    if (!purchase) {
      return NextResponse.json({
        ...baseResponse,
        ok: false,
        reconcile: "needs_manual_reconcile",
        tgToken: null,
        purchasePayload: { transaction_id: paymentId },
        supabase: supabaseResult,
      });
    }

    const isGift = purchase.tag === "gift_certificate";
    const sum = Number(purchase.sum) || 0;
    const currency = purchase.currency?.trim().toUpperCase() || "";
    const purchasePayload = {
      site_language: purchase.locale?.trim() || undefined,
      product_type: isGift ? "gift" : "tariff",
      tariff_label: purchase.tariff_label?.trim() || undefined,
      currency: currency || undefined,
      value: sum,
      payment_id: paymentId,
    };

    if (firstPaid) {
      const courseName = purchase.course_name?.trim() || (isGift ? "" : "unknown_course");
      const tariff = telegramTariff(purchase);
      const fio = purchase.fi?.trim();
      const email = purchase.email?.trim().toLowerCase();
      const phone = normalizePhone(purchase.phone ?? "");
      const lessons = Math.max(0, Number(purchase.lessons) || 0);
      const perWorkout = lessons > 0 ? sum / lessons : 0;
      const dateStr = formatPurchaseDate(new Date());

      const phoneLine = phone
        ? `<b>Тел:</b> <a href="tel:${escapeTgHtml(phone)}">${escapeTgHtml(phone)}</a>`
        : `<b>Тел:</b> —`;

      const msg =
        `<b>✅ Новая покупка ${escapeTgHtml(courseName)}</b>\n` +
        `${escapeTgHtml(tariff)}\n` +
        `<b>Дата:</b> ${escapeTgHtml(dateStr)}\n` +
        `<b>Имя:</b> ${escapeTgHtml(fio || "—")}\n` +
        `${phoneLine}\n` +
        `<b>Email:</b> ${escapeTgHtml(email || "—")}\n` +
        `<b>Сумма:</b> ${escapeTgHtml(formatMoney(sum, currency))}\n` +
        `<b>Кол-во тренировок:</b> ${escapeTgHtml(String(lessons))}\n` +
        `<b>Стоимость за тренировку:</b> ${escapeTgHtml(
          lessons > 0 ? formatMoney(perWorkout, currency) : "—"
        )}\n` +
        `<b>PaymentID:</b> <code>${escapeTgHtml(paymentId)}</code>`;

      try {
        const tgResult = await sendTelegramMessage(msg);
        logStage("telegram_send", tgResult.ok ? "ok" : "error", { paymentId });
      } catch {
        logStage("telegram_send", "error", { paymentId, reason: "send_failed" });
      }
    }

    return NextResponse.json({
      ...baseResponse,
      tgToken: purchase.tg_link_token?.trim() || null,
      purchasePayload,
      supabase: supabaseResult,
    });
  } catch (e: any) {
    console.error("check-payment error:", e);
    return NextResponse.json(
      {
        ok: false,
        status: "error",
        error: "Server error",
        details: String(e?.message ?? e),
      },
      { status: 500 }
    );
  }
}
