import "server-only";
import { findOrder } from "./purchases";
import { normalizeId } from "./vpos";

const texts = {
  ru: {
    title: "Вернитесь в Telegram",
    notes: [
      "После успешной оплаты ваш баланс будет автоматически пополнен.",
      "Если вы не завершили оплату, вернитесь в бот.",
      "Вы можете закрыть эту страницу.",
    ],
    button: "Вернуться в Telegram",
  },
  en: {
    title: "Return to Telegram",
    notes: [
      "After a successful payment, your balance will be topped up automatically.",
      "If you have not completed the payment, return to the bot.",
      "You can close this page.",
    ],
    button: "Back to Telegram",
  },
};

// A static page: it never checks or changes a payment. Do not render bank data,
// Telegram identifiers, query parameters or the website's account-linking flow.
export async function botResult(rawId: string, locale: keyof typeof texts) {
  const id = normalizeId(rawId);
  if (!id || !process.env.AMERIA_BOT_SIGNING_SECRET) return null;
  const p = await findOrder(id, 1500).catch(() => null);
  if (!p) return null;
  const { title, notes, button } = texts[locale];
  return new Response(`<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · IDC</title>
<style>
body{margin:0;background:#050816;color:#fff;font:16px/1.5 system-ui;display:grid;place-items:center;min-height:100dvh}
main{margin:20px;padding:28px;max-width:380px;border:1px solid #ffffff24;border-radius:24px;background:#ffffff0c;text-align:center}
h1{font-size:24px;line-height:1.25;margin:0}p{color:#c6c8d4;margin:14px 0 24px}
a{display:block;padding:12px;border-radius:32px;background:#cc007c;color:white;text-decoration:none;font-weight:600}
a:hover{background:#ae006a}a:focus-visible{outline:3px solid white;outline-offset:4px}
</style></head><body><main><h1>${title}</h1>${notes.map(note => `<p>${note}</p>`).join("")}
<a href="https://t.me/IDCMAIN_bot">${button}</a></main></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}
