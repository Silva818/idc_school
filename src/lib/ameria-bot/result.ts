import "server-only";
import { findOrder } from "./purchases";
import { bankStatus, normalizeId } from "./vpos";

const messages = {
  paid: ["Оплата подтверждена", "Покупка зачислена. Вернитесь в Telegram."],
  declined: ["Платёж отклонён", "Банк не подтвердил оплату. Вернитесь в Telegram."],
  canceled: ["Оплата отменена", "Заказ не оплачен. Вернитесь в Telegram."],
  refunded: ["Платёж возвращён", "Банк сообщил о возврате платежа."],
  pending: ["Проверяем оплату", "Можно закрыть страницу и вернуться в Telegram. Повторно платить не нужно."],
  unverified: ["Не удалось подтвердить оплату", "Если деньги списаны, не платите повторно. Обратитесь в поддержку через Telegram."],
};

// The browser can display a status, never change it. Do not render bank data,
// Telegram identifiers, query parameters or the website's account-linking flow.
export async function botResult(rawId: string) {
  const id = normalizeId(rawId);
  if (!id || !process.env.AMERIA_BOT_SIGNING_SECRET) return null;
  const p = await findOrder(id, 1500).catch(() => null);
  if (!p) return null;
  let status: keyof typeof messages = "pending";
  if (p.status === "Paid" && p.paid_at && p.processed_at) status = "paid";
  else if (p.status === "Created") {
    const bank = await bankStatus(p).catch(() => "unverified" as const);
    if (bank !== "paid") status = bank;
  }
  const [title, note] = messages[status];
  const refresh = status === "pending" && Date.now() - Date.parse(p.created_time) < 21 * 60_000;
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="12">' : ""}
<title>${title} · IDC</title>
<style>
body{margin:0;background:#050816;color:#fff;font:16px/1.5 system-ui;display:grid;place-items:center;min-height:100dvh}
main{margin:20px;padding:28px;max-width:380px;border:1px solid #ffffff24;border-radius:24px;background:#ffffff0c;text-align:center}
h1{font-size:24px;line-height:1.25;margin:0}p{color:#c6c8d4;margin:14px 0 24px}
a{display:block;padding:12px;border-radius:32px;background:#cc007c;color:white;text-decoration:none;font-weight:600}
a:hover{background:#ae006a}a:focus-visible{outline:3px solid white;outline-offset:4px}
</style></head><body><main><h1>${title}</h1><p>${note}</p>
<a href="https://t.me/IDCMAIN_bot">Вернуться в Telegram</a></main></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}
