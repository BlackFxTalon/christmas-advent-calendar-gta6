import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createBotServer } from "../server.mjs";
import { createPostgresProgressStore } from "../progress-store.mjs";
import { getTariff, isValidEmail } from "../payments.mjs";

function createPaymentPool() {
  const orders = new Map();
  const passes = new Map();

  async function query(sql, values = []) {
    const stmt = String(sql).replace(/\s+/gu, " ").trim();
    if (stmt === "BEGIN" || stmt === "COMMIT" || stmt === "ROLLBACK") return { rows: [] };

    if (stmt.startsWith("INSERT INTO public.bot_payment_orders")) {
      const [orderId, orderSecretHash, tier, amountRub] = values;
      const row = {
        order_id: orderId,
        order_secret_hash: orderSecretHash,
        tier,
        amount_rub: Number(amountRub),
        yookassa_payment_id: null,
        status: "pending",
        access_token_plaintext: null,
        paid_at: null,
      };
      orders.set(orderId, row);
      return { rows: [{ ...row }] };
    }
    if (stmt.startsWith("UPDATE public.bot_payment_orders SET yookassa_payment_id")) {
      const [orderId, paymentId] = values;
      const row = orders.get(orderId);
      if (row) row.yookassa_payment_id = paymentId;
      return { rows: [] };
    }
    if (stmt.startsWith("SELECT order_id, order_secret_hash")) {
      if (stmt.includes("WHERE order_id = $1")) {
        const row = orders.get(values[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (stmt.includes("WHERE yookassa_payment_id = $1")) {
        const row = [...orders.values()].find((r) => r.yookassa_payment_id === values[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
    }
    if (stmt.startsWith("SELECT order_id, tier, status, access_token_plaintext FROM public.bot_payment_orders")) {
      const row = orders.get(values[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (stmt.startsWith("INSERT INTO public.bot_access_passes")) {
      const [tokenHash, tier, externalPaymentId] = values;
      if (![...passes.values()].some((p) => p.external_payment_id === externalPaymentId)) {
        passes.set(tokenHash, { tokenHash, tier, status: "issued", external_payment_id: externalPaymentId });
      }
      return { rows: [] };
    }
    if (stmt.startsWith("UPDATE public.bot_payment_orders SET status = 'succeeded'")) {
      const [orderId, paymentId, token] = values;
      const row = orders.get(orderId);
      row.status = "succeeded";
      row.yookassa_payment_id ??= paymentId;
      row.access_token_plaintext ??= token;
      row.paid_at ??= "2026-12-03T12:00:00.000Z";
      return { rows: [{ tier: row.tier, access_token_plaintext: row.access_token_plaintext }] };
    }
    if (stmt.startsWith("UPDATE public.bot_payment_orders SET status = 'canceled'")) {
      const row = orders.get(values[0]);
      if (row && row.status === "pending") row.status = "canceled";
      return { rows: [] };
    }
    throw new Error(`Unexpected mock SQL: ${stmt}`);
  }

  return {
    query,
    async connect() { return { query, release() {} }; },
    orders,
    passes,
  };
}

function createServerInvoker(pool, overrides = {}) {
  const server = createBotServer({
    token: "test-token",
    webhookSecret: "test-secret",
    yooKassaShopId: "123456",
    yooKassaSecretKey: "test_secret_key",
    publicBaseUrl: "https://midnight12case.ru",
    botUsername: "midnight12_case_bot",
    progressStore: createPostgresProgressStore({ pool }),
    ...overrides,
  });
  const handler = server.listeners("request")[0];

  return async function request({ method = "GET", path = "/", body } = {}) {
    const chunks = [];
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const response = {
      statusCode: 200,
      writeHead(code) { this.statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); finish(); },
      on() {},
    };
    const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Readable.from(payload);
    req.method = method;
    req.url = path;
    req.headers = { "content-type": "application/json" };
    handler(req, response);
    await done;
    return {
      status: response.statusCode,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    };
  };
}

test("тарифы и валидация email для чека 54-ФЗ", () => {
  assert.equal(getTariff("standard").amountRub, 990);
  assert.equal(getTariff("archive").amountRub, 1490);
  assert.equal(getTariff("unknown"), null);
  assert.equal(isValidEmail("buyer@example.com"), true);
  assert.equal(isValidEmail("not-an-email"), false);
});

test("POST /payments/create возвращает 503, если ключи ЮKassa ещё не заданы", async () => {
  const pool = createPaymentPool();
  const req = createServerInvoker(pool, { yooKassaShopId: "", yooKassaSecretKey: "" });
  const res = await req({
    method: "POST",
    path: "/payments/create",
    body: { tier: "standard", email: "buyer@example.com" },
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, "payments_not_configured");
});

test("полный цикл ЮKassa: create → webhook (с перепроверкой API) → status → идемпотентность", async (t) => {
  const pool = createPaymentPool();
  const originalFetch = globalThis.fetch;
  let capturedReturnUrl = "";
  let ykPaymentStatus = "succeeded";

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target === "https://api.yookassa.ru/v3/payments" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.amount.value, "990.00");
      assert.equal(payload.receipt.customer.email, "buyer@example.com");
      assert.equal(payload.receipt.items[0].vat_code, 1);
      capturedReturnUrl = payload.confirmation.return_url;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "yk_pay_001",
          status: "pending",
          confirmation: { confirmation_url: "https://yoomoney.ru/checkout/payments/v2/contract?orderId=yk_pay_001" },
        }),
      };
    }
    if (target === "https://api.yookassa.ru/v3/payments/yk_pay_001" && init.method === "GET") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "yk_pay_001",
          status: ykPaymentStatus,
          amount: { value: "990.00", currency: "RUB" },
        }),
      };
    }
    return originalFetch(url, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const req = createServerInvoker(pool);

  const created = await req({
    method: "POST",
    path: "/payments/create",
    body: { tier: "standard", email: "buyer@example.com" },
  });
  assert.equal(created.status, 200);
  assert.match(created.body.confirmationUrl, /^https:\/\/yoomoney\.ru\//u);

  const returnParams = new URL(capturedReturnUrl).searchParams;
  const orderId = returnParams.get("order");
  const secret = returnParams.get("s");
  assert.equal(orderId, created.body.orderId);

  const wrongSecret = await req({
    method: "GET",
    path: `/payments/status?order=${orderId}&s=wrong_secret_1234567890`,
  });
  assert.equal(wrongSecret.status, 404);

  const hook = await req({
    method: "POST",
    path: "/payments/yookassa/webhook",
    body: { event: "payment.succeeded", object: { id: "yk_pay_001", metadata: { order_id: orderId } } },
  });
  assert.equal(hook.status, 200);
  assert.equal(hook.body.status, "succeeded");
  assert.equal(pool.passes.size, 1);

  const statusRes = await req({
    method: "GET",
    path: `/payments/status?order=${orderId}&s=${secret}`,
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.status, "succeeded");
  assert.match(statusRes.body.code, /^p_[A-Za-z0-9_-]{24}$/u);
  assert.equal(statusRes.body.deepLink, `https://t.me/midnight12_case_bot?start=${statusRes.body.code}`);

  // Повторный webhook не создаёт второй пропуск и не меняет код
  const repeatHook = await req({
    method: "POST",
    path: "/payments/yookassa/webhook",
    body: { event: "payment.succeeded", object: { id: "yk_pay_001" } },
  });
  assert.equal(repeatHook.status, 200);
  assert.equal(pool.passes.size, 1);

  const statusAfter = await req({
    method: "GET",
    path: `/payments/status?order=${orderId}&s=${secret}`,
  });
  assert.equal(statusAfter.body.code, statusRes.body.code);
});

test("тариф «Для двоих» (archive, 1490 ₽) выпускает 2 уникальные ссылки активации", async (t) => {
  const pool = createPaymentPool();
  const originalFetch = globalThis.fetch;
  let capturedReturnUrl = "";

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target === "https://api.yookassa.ru/v3/payments" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.amount.value, "1490.00");
      capturedReturnUrl = payload.confirmation.return_url;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "yk_pay_duo_01",
          status: "pending",
          confirmation: { confirmation_url: "https://yoomoney.ru/checkout/duo" },
        }),
      };
    }
    if (target === "https://api.yookassa.ru/v3/payments/yk_pay_duo_01") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "yk_pay_duo_01",
          status: "succeeded",
          amount: { value: "1490.00", currency: "RUB" },
        }),
      };
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const req = createServerInvoker(pool);
  const created = await req({
    method: "POST",
    path: "/payments/create",
    body: { tier: "archive", email: "duo@example.com" },
  });
  assert.equal(created.status, 200);

  const returnParams = new URL(capturedReturnUrl).searchParams;
  const orderId = returnParams.get("order");
  const secret = returnParams.get("s");

  const statusRes = await req({
    method: "GET",
    path: `/payments/status?order=${orderId}&s=${secret}`,
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.status, "succeeded");
  assert.equal(pool.passes.size, 2);
  assert.equal(statusRes.body.passes.length, 2);
  assert.notEqual(statusRes.body.passes[0].code, statusRes.body.passes[1].code);
  assert.match(statusRes.body.passes[0].deepLink, /^https:\/\/t\.me\/midnight12_case_bot\?start=p_/u);
  assert.match(statusRes.body.passes[1].deepLink, /^https:\/\/t\.me\/midnight12_case_bot\?start=p_/u);
});
