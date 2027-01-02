// node --test test/ameria-bot.test.mjs (Node 22.22+). No env files or live transports.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const load = createRequire(import.meta.url);
registerHooks({
  resolve(name, ctx, next) {
    if (name === "server-only") return next("next/dist/compiled/server-only/empty.js", ctx);
    if (name.startsWith("@/")) return next(fileURLToPath(new URL(`../src/${name.slice(2)}.ts`, import.meta.url)), ctx);
    if (name.startsWith("./") && ctx.parentURL?.endsWith(".ts")) return next(`${name}.ts`, ctx);
    return next(name, ctx);
  },
  load(url, ctx, next) {
    if (!url.endsWith(".ts")) return next(url, ctx);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    return { shortCircuit: true, format: "commonjs", source: outputText };
  },
});

const tgId = 53928252;
const key = randomBytes(32).toString("hex");
const order = {
  checkoutId: "a1234567-1111-8b01-8888-000011112222", course: "light", currency: "EUR",
  tariffId: "short12", email: "buyer@example.invalid", fullName: "Test", tgId,
};
const paymentId = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const env = {
  SUPABASE_ENABLED: "true", SUPABASE_WRITE_PURCHASES: "true", SUPABASE_SERVICE_ROLE_KEY: "mock",
  SUPABASE_URL: "https://db.invalid", AMERIA_VPOS_BASE: "https://bank.invalid/vpos",
  AMERIA_CLIENT_ID: "mock", AMERIA_USERNAME: "mock", AMERIA_PASSWORD: "mock",
  APP_BASE_URL: "https://site.invalid", AMERIA_BOT_SIGNING_SECRET: key, AMERIA_TEST_TG_ID: String(tgId),
  TELEGRAM_BOT_TOKEN: "mock", TELEGRAM_CHAT_ID: "1",
};
Object.assign(process.env, env);
const create = load("../src/app/api/internal/ameria/create/route.ts").POST;
const check = load("../src/app/api/internal/ameria/check/route.ts").POST;
const website = load("../src/app/api/check-payment/route.ts").POST;
const mark = load("../src/lib/supabase/purchases.ts").markPurchasePaidAndProcess;
const back = load("../src/app/pay/ameria/return/route.ts").GET;
const { NextRequest } = load("next/server");
const returned = () => back(new NextRequest(`https://site.invalid/pay/ameria/return?locale=ru&paymentID=${paymentId}&responseCode=00`));
const json = (body, status = 200) => Response.json(body, { status });
function request(op, input, { secret = key, time = Date.now(), signedOp = op, signedInput = input } = {}) {
  const nonce = randomBytes(16).toString("hex");
  const signature = createHmac("sha256", secret)
    .update(`POST\n/api/internal/ameria/${signedOp}\n${time}\n${nonce}\n${JSON.stringify(signedInput)}`).digest("hex");
  return new Request(`https://site.invalid/api/internal/ameria/${op}`, {
    method: "POST", body: JSON.stringify(input),
    headers: { "content-type": "application/json", "x-ameria-time": String(time),
      "x-ameria-nonce": nonce, "x-ameria-signature": signature },
  });
}
const issue = (input = order) => create(request("create", input));
const confirm = async () => (await check(request("check", { paymentId, tgId }))).json();

function setup(t) {
  Object.assign(process.env, env);
  const db = { init: 0, deposits: 0, rpc: 0, credits: 0, tg: 0, writes: 0, unexpected: 0 };
  db.logs = [];
  for (const k of ["warn", "info", "log", "error"]) t.mock.method(console, k, (...args) => db.logs.push(args));
  t.after(() => assert.equal(db.unexpected, 0));
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const { host, pathname, searchParams: q } = new URL(input);
    const body = options.body && JSON.parse(options.body);
    if (host === "bank.invalid" && pathname.endsWith("/InitPayment")) {
      db.init++;
      db.bank = body;
      if (db.initError) throw new Error(order.email);
      return json(db.initReply ?? { ResponseCode: 1, PaymentID: paymentId });
    }
    if (host === "bank.invalid" && pathname.endsWith("/GetPaymentDetails")) {
      db.deposits++;
      db.detailsId = body.PaymentID;
      if (db.timeout) throw new DOMException(order.email, "TimeoutError");
      if (db.badHttp) return json({ ResponseCode: "0999", ResponseMessage: order.email }, 502);
      if (db.badJson) return new Response(order.email);
      return json({
        ResponseCode: "00", PaymentState: "payment_deposited", OrderStatus: 2,
        OrderID: db.bank.OrderID, PaymentID: body.PaymentID, Currency: db.bank.Currency,
        Amount: db.bank.Amount, DepositedAmount: db.bank.Amount, RefundedAmount: 0, ...db.details,
      });
    }
    if (host === "api.telegram.org") { db.tg++; return json({ ok: true }); }
    if (host !== "db.invalid") { db.unexpected++; throw new Error("unexpected host"); }
    if (pathname === "/rest/v1/clients" && options.method === "GET") {
      if (db.unknown || (db.emailOnly && q.has("tgid"))) return json([]);
      return json([{ is_active: true, email: order.email }]);
    }
    if (pathname === "/rest/v1/rpc/process_paid_purchase") {
      db.rpc++;
      if (db.rpcError || body.p_purchase_id !== db.row.id || db.row.status !== "Paid") return json({ ok: false });
      if (db.row.source_channel === "telegram_bot" && !db.row.paid_at) return json({ ok: false });
      if (!db.row.processed_at) db.credits++;
      db.row.processed_at = new Date().toISOString();
      return json({ ok: true });
    }
    if (pathname !== "/rest/v1/purchases") { db.unexpected++; throw new Error("unknown route"); }
    if (db.failChannel && q.get("select") === "id" && q.has("source_channel")) return json({}, 503);
    const matches = () => db.row && Array.from(q).every(([k, v]) => {
      if (k === "select" || k === "limit" || k === "on_conflict") return true;
      if (v === "is.null") return db.row[k] == null;
      if (v === "not.is.null") return db.row[k] != null;
      if (v.startsWith("ilike.")) return v.slice(6).replaceAll("\\_", "_").toLowerCase() === db.row[k]?.toLowerCase();
      if (v.startsWith("not.in.")) return !v.slice(8, -1).split(",").includes(db.row[k]);
      return v === `eq.${db.row[k]}`;
    });
    if (options.method === "GET") return json(matches() ? [db.row] : []);
    if (options.method === "POST") {
      if (db.failReserve) return json({}, 500);
      if (db.row) return json({}, 409);
      db.row = { id: "website", paid_at: null, processed_at: null, ...body };
    } else if (options.method === "PATCH") {
      if (db.race) db.race(db.row);
      if (!matches()) return json([]);
      if ((body.id_payment && db.failBind) || (body.paid_at && db.failDate)) return json({}, 500);
      Object.assign(db.row, body);
    } else { db.unexpected++; throw new Error("unexpected method"); }
    db.writes++;
    return json([db.row]);
  });
  return db;
}

test("auth rejects unsigned, wrong body/path/key, stale and replayed requests", async t => {
  const db = setup(t);
  for (const opts of [{ secret: "wrong" }, { signedOp: "check" }, { signedInput: {} }, { time: Date.now() - 61000 }]) {
    assert.equal((await create(request("create", order, opts))).status, 401);
  }
  assert.equal((await check(new Request("https://site.invalid/api/internal/ameria/check", { method: "POST" }))).status, 401);
  assert.equal(db.init + db.writes, 0);
  const req = request("create", order);
  const replay = req.clone();
  assert.equal((await create(req)).status, 200);
  assert.equal((await create(replay)).status, 401);
  assert.equal(db.init, 1);
});

test("pilot and catalog reject overrides before bank or order creation", async t => {
  const db = setup(t);
  for (const invalid of [{ amount: 1 }, { sum: 1 }, { lessons: 1 }, { payment_provider: "other" },
    { source_channel: "website" }, { course: "crossfit" }, { currency: "RUB" }, { tgId: 1 },
    { tariffId: "__proto__" }, { checkoutId: order.checkoutId.replace("8b01", "4000") }]) {
    assert.ok((await issue({ ...order, ...invalid })).status >= 400);
  }
  process.env.AMERIA_TEST_TG_ID = "1";
  assert.equal((await issue()).status, 403);
  assert.equal(db.init + db.writes, 0);
});

for (const course of ["light", "classic", "pullups", "handstand"]) {
  for (const [currency, prices] of Object.entries({ EUR: [11, 108, 120, 288], USD: [13, 132, 144, 360] })) {
    for (const [i, tariffId] of ["short1", "short12", "long12", "long36"].entries()) {
      test(`${course} ${currency} ${tariffId} correct price, metadata and settlement`, async t => {
        const db = setup(t);
        const result = await (await issue({ ...order, course, currency, tariffId })).json();
        assert.deepEqual(result, { paymentId, paymentLink: `https://bank.invalid/vpos/Payments/Pay?id=${paymentId}&lang=ru` });
        assert.equal(db.bank.Amount, prices[i]);
        assert.equal(db.bank.Currency, currency === "EUR" ? "978" : "840");
        assert.equal(db.bank.Description, "I Do Calisthenics - " +
          ["1 lesson", "12 lessons (4 weeks)", "12 lessons (8 weeks)", "36 lessons"][i]);
        assert.equal(db.bank.Opaque, JSON.stringify({
          tariffId, courseName: `ds_${currency.toLowerCase()}_${course}`, currency, locale: "ru",
        }));
        assert.equal(db.bank.BackURL, "https://site.invalid/pay/ameria/return?locale=ru");
        assert.equal(db.bank.Timeout, 1200);
        assert.equal(db.row.course_name, `ds_${currency.toLowerCase()}_${course}`);
        assert.equal(db.row.tag, tariffId);
        assert.equal(db.row.format, "ds");
        assert.equal(db.row.currency, currency);
        assert.equal(db.row.lessons, [1, 12, 12, 36][i]);
        assert.equal(db.row.sum, prices[i]);
        assert.equal(db.row.source_channel, "telegram_bot");
        assert.equal(db.row.payment_provider, "ameria");
        assert.equal(db.row.tgid, tgId);
        assert.equal((await confirm()).status, "paid");
        assert.ok(Date.parse(db.row.paid_at) && db.row.processed_at);
        assert.equal(db.credits, 1);
        assert.equal(db.tg, 0);
      });
    }
  }
}

for (const [kind, raw] of [["lower", paymentId.toLowerCase()], ["upper", paymentId], ["mixed", paymentId.replace("AAAA", "aAaA")]]) {
  test(`PaymentID ${kind}: preserve bank spelling in storage, first link, reissue and details`, async t => {
    const db = setup(t);
    db.initReply = { ResponseCode: 1, PaymentID: raw };
    for (const reissued of [false, true]) {
      assert.deepEqual(await (await issue()).json(), {
        paymentId: raw, paymentLink: `https://bank.invalid/vpos/Payments/Pay?id=${raw}&lang=ru`,
      });
      assert.equal(db.row.id_payment, raw);
      assert.equal(db.init, 1);
      assert.deepEqual(db.logs.splice(0), [["ameria_payment", {
        stage: "payment_link", reissued, payment_id_case: kind, payment_id_changed: false,
      }]]);
    }
    db.details = { PaymentID: raw === paymentId ? raw.toLowerCase() : paymentId };
    assert.match(await (await returned()).text(), /Вернитесь в Telegram/);
    assert.equal((await confirm()).status, "paid");
    assert.equal(db.detailsId, raw);
    assert.equal(db.row.id_payment, raw);
    assert.equal((await confirm()).status, "paid");
    assert.equal(db.credits, 1);
  });
}

test("non-UUID PaymentID remains case sensitive", async t => {
  const db = setup(t);
  db.initReply = { ResponseCode: 1, PaymentID: "Case-Sensitive" };
  await issue();
  db.details = { PaymentID: "case-sensitive" };
  const result = await check(request("check", { paymentId: "Case-Sensitive", tgId }));
  assert.equal((await result.json()).status, "unverified");
  assert.equal(db.rpc, 0);
});

test("existing clients only; email fallback; concurrent and repeated create use one InitPayment", async t => {
  const db = setup(t);
  db.unknown = true;
  assert.equal((await issue()).status, 409);
  assert.equal(db.init, 0);
  db.unknown = false;
  db.emailOnly = true;
  const first = await Promise.all([issue(), issue()]);
  assert.ok(first.some(r => r.status === 200));
  assert.equal((await (await issue()).json()).paymentId, paymentId);
  assert.equal((await issue({ ...order, tariffId: "long12" })).status, 409);
  db.row.created_time = new Date(0).toISOString();
  assert.equal((await issue()).status, 409);
  assert.equal(db.init, 1);
});

for (const failure of ["failReserve", "initError", "failBind", "initReply"]) {
  test(`${failure}: no URL and no second InitPayment for a reservation`, async t => {
    const db = setup(t);
    db[failure] = failure === "initReply" ? { ResponseCode: "1", PaymentID: paymentId } : true;
    for (let i = 0; i < 2; i++) assert.equal((await (await issue()).json()).paymentLink, undefined);
    assert.equal(db.init, failure === "failReserve" ? 0 : 1);
  });
}

test("diagnostics: InitPayment logs only stage, fixed reason and short numeric bank code", async t => {
  const db = setup(t);
  for (const [code, expected] of [["0123", { response_code: "0123" }], [order.email, {}], [tgId, {}], [paymentId, {}]]) {
    db.row = null;
    db.initReply = { ResponseCode: code, ResponseMessage: order.email, PaymentID: paymentId };
    assert.deepEqual(await (await issue()).json(), { error: "order_unavailable" });
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "InitPayment", reason: "init_rejected", ...expected }]]);
  }
  db.row = null;
  db.initError = true;
  await issue();
  assert.deepEqual(db.logs, [["ameria_payment", { stage: "InitPayment", reason: "request_failed" }]]);
});

test("diagnostics: transport, strict verification and RPC never log payloads or exceptions", async t => {
  const db = setup(t);
  await issue();
  db.logs.length = 0;
  for (const [flag, reason] of [["badJson", "invalid_response"], ["timeout", "timeout"], ["badHttp", "http_error"]]) {
    db[flag] = true;
    assert.deepEqual(await confirm(), { status: "unverified" });
    db[flag] = false;
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "GetPaymentDetails", reason,
      ...(flag === "badHttp" && { response_code: "0999" }) }]]);
  }
  for (const [details, reason] of [[{ DepositedAmount: 1 }, "deposit_mismatch"], [{ Currency: null }, "missing_Currency"],
    [{ RespCode: order.email }, "conflicting_codes"], [{ PaymentID: order.email }, "payment_id_mismatch"]]) {
    db.details = { ...details, ResponseMessage: order.email };
    assert.deepEqual(await confirm(), { status: "unverified" });
    assert.deepEqual(db.logs.splice(0), [["ameria_payment", { stage: "GetPaymentDetails", reason, response_code: "00" }]]);
  }
  db.details = { PaymentState: "payment_started" };
  assert.equal((await confirm()).status, "pending");
  assert.deepEqual(db.logs, []);
  db.details = {};
  db.failDate = true;
  await confirm();
  db.failDate = false;
  db.rpcError = true;
  await confirm();
  assert.deepEqual(db.logs, [
    ["ameria_payment", { stage: "mark_paid", reason: "http_error" }],
    ["ameria_payment", { stage: "process_paid_purchase", reason: "rpc_rejected" }],
  ]);
  assert.equal(db.credits, 0);
});

test("strict confirmation rejects incomplete deposits, holds, refunds, conflicting codes and identifiers", async t => {
  const db = setup(t);
  await issue();
  for (const details of [
    { ResponseCode: 1 }, { RespCode: "05" }, { OrderStatus: "0" }, { OrderID: -1 },
    { PaymentID: "DIFFERENT" }, { PaymentState: "payment_approved" }, { PaymentState: "not_deposited" },
    { Amount: 109 }, { DepositedAmount: 107 }, { RefundedAmount: 1 }, { Currency: "840" },
    ...["ResponseCode", "OrderStatus", "OrderID", "PaymentState", "Currency", "Amount",
      "DepositedAmount", "RefundedAmount"].map(k => ({ [k]: null })),
  ]) {
    db.details = details;
    assert.notEqual((await confirm()).status, "paid");
  }
  assert.equal(db.row.status, "Created");
  assert.equal(db.rpc, 0);
});

test("restart without a browser: parallel checks, no second credit, issuance disabled", async t => {
  const db = setup(t);
  await issue();
  delete process.env.AMERIA_TEST_TG_ID;
  const results = await Promise.all([confirm(), confirm()]);
  const date = db.row.paid_at;
  assert.ok(results.every(r => r.status === "paid"));
  assert.equal((await confirm()).status, "paid");
  assert.equal(db.row.paid_at, date);
  assert.equal(db.init, 1);
  assert.equal(db.credits, 1);
});

test("failed paid_at blocks bot credit; failed RPC is recoverable without overwriting paid_at", async t => {
  const db = setup(t);
  await issue();
  db.failDate = true;
  assert.equal((await confirm()).status, "unverified");
  assert.equal(db.row.status, "Created");
  assert.equal(db.rpc, 0);
  db.failDate = false;
  db.rpcError = true;
  assert.equal((await confirm()).status, "unverified");
  const first = db.row.paid_at;
  db.rpcError = false;
  assert.equal((await confirm()).status, "paid");
  assert.equal(first, db.row.paid_at);
  assert.equal(db.init, 1);
});

test("late manual checks after the link expires can finish an unprocessed purchase exactly once", async t => {
  const db = setup(t);
  await issue();
  db.row.created_time = new Date(Date.now() - 21 * 60_000).toISOString();
  db.details = { DepositedAmount: 1 };
  assert.equal((await confirm()).status, "unverified");
  assert.equal(db.credits, 0);
  db.details = {};
  db.rpcError = true;
  assert.equal((await confirm()).status, "unverified");
  const first = db.row.paid_at;
  db.rpcError = false;
  assert.equal((await confirm()).status, "paid");
  assert.equal((await confirm()).status, "paid");
  assert.equal(first, db.row.paid_at);
  assert.equal(db.init, 1);
  assert.equal(db.credits, 1);
});

test("concurrent change cannot credit a different amount", async t => {
  const db = setup(t);
  await issue();
  db.race = row => { row.sum += 1; };
  assert.equal((await confirm()).status, "unverified");
  assert.equal(db.rpc, 0);
});

test("Vercel never processes Railway, website, other providers or a different owner", async t => {
  const db = setup(t);
  await issue();
  const row = db.row;
  for (const change of [{ id: row.id.replace("8b01", "4000") }, { tgid: 1 },
    { source_channel: "website" }, { payment_provider: "yookassa" }, { payment_provider: "robokassa" }]) {
    db.row = { ...row, ...change };
    assert.equal((await confirm()).status, "not_found");
  }
  assert.equal(db.deposits + db.rpc, 0);
});

test("website confirmation, creation and manual RPC helper cannot claim a Telegram order", async t => {
  const db = setup(t);
  await issue();
  const original = structuredClone(db.row);
  assert.equal((await mark(paymentId)).ok, false);
  const res = await website(request("check", { paymentId }));
  assert.equal(res.status, 409);
  assert.equal(db.deposits, 0);
  assert.equal((await res.json()).paid, false);
  const { upsertPurchaseCreated } = load("../src/lib/supabase/purchases.ts");
  assert.equal((await upsertPurchaseCreated({ id_payment: paymentId })).ok, false);
  assert.equal(db.rpc + db.tg, 0);
  assert.deepEqual(db.row, original);
});

test("public check excludes Railway and Vercel before VPOS, even with mixed case and a pending bank", async t => {
  const db = setup(t);
  await issue();
  db.details = { PaymentState: "payment_started", ResponseCode: "0-100", OrderStatus: 0 };
  for (const id of [order.checkoutId, order.checkoutId.replace("8b01", "4000")]) {
    Object.assign(db.row, { id, id_payment: "Mixed_Id-001", tgid: 1 });
    const result = await website(request("check", { paymentId: "mixed_id-001" }));
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { ok: false, paid: false, status: "error" });
  }
  assert.equal(db.deposits + db.rpc + db.tg, 0);
});

test("channel lookup outage preserves website fallback and independent pre-write bot guard", async t => {
  const db = setup(t);
  await issue();
  db.failChannel = true;
  assert.equal((await website(request("check", { paymentId }))).status, 409);
  assert.equal(db.credits + db.tg, 0);
  db.row.source_channel = "website";
  db.details = { PaymentState: "payment_started", ResponseCode: "0-100", OrderStatus: 0 };
  const pending = await website(request("check", { paymentId }));
  assert.equal((await pending.json()).status, "pending");
  db.details = {};
  assert.equal((await (await website(request("check", { paymentId }))).json()).paid, true);
  assert.equal(db.credits, 1);
  assert.equal(db.tg, 1);
});

test("same BackURL: Telegram result is static, read-only and never shows registration or website links", async t => {
  const db = setup(t);
  await issue();
  const writes = db.writes;
  const html = await (await returned()).text();
  assert.match(html, /<html lang="ru">/);
  assert.ok(html.includes("<h1>Вернитесь в Telegram</h1>" +
    "<p>После успешной оплаты ваш баланс будет автоматически пополнен.</p>" +
    "<p>Если вы не завершили оплату, вернитесь в бот.</p>" +
    "<p>Вы можете закрыть эту страницу.</p>"));
  assert.doesNotMatch(html, /refresh|start=|buyer@|paymentID|Регистрация|#pricing/);
  assert.equal(db.deposits + db.rpc + db.tg, 0);
  assert.equal(db.writes, writes);
  const english = await (await back(new NextRequest(
    `https://site.invalid/pay/ameria/return?locale=en&paymentID=${paymentId}`))).text();
  assert.match(english, /<html lang="en">[\s\S]*<h1>Return to Telegram<\/h1>[\s\S]*Back to Telegram/);
  assert.doesNotMatch(english, /[а-яё]/i);
  await confirm();
  assert.equal(await (await returned()).text(), html);
  assert.equal(db.credits, 1);
});

for (const gift of [true, false]) {
  test(`website ${gift ? "gift" : "tariff"} keeps return, token, analytics, paid_at and single notification`, async t => {
    const db = setup(t);
    const handler = gift ? load("../src/app/api/create-gift-payment/route.ts") : load("../src/app/api/create-payment/route.ts");
    const data = gift ? { buyerName: "Buyer", buyerEmail: order.email, buyerPhone: "2025550123", recipientName: "Test" }
      : { fullName: "Buyer", email: order.email, phone: "2025550123", courseName: "calisthenics_light", tariffId: "short12" };
    const result = await (await handler.POST(request("create", { ...data, amount: 108, currency: "EUR", locale: "ru" }))).json();
    assert.ok(result.paymentUrl);
    assert.equal(db.row.source_channel, "website");
    assert.match((await returned()).headers.get("location"), /\/ru\/pay\/success\?paymentId=/);
    for (let i = 0; i < 2; i++) {
      const out = await (await website(request("check", { paymentId }))).json();
      assert.equal(out.tgToken, result.tgToken);
      assert.equal(out.purchasePayload.product_type, gift ? "gift" : "tariff");
      assert.equal(out.purchasePayload.value, 108);
    }
    assert.ok(db.row.paid_at);
    assert.equal(db.tg, 1);
    assert.equal(db.credits, 1);
  });
}
