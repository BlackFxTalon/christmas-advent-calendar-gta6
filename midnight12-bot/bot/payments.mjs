import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { buildDeepLink, generateAccessToken, hashAccessToken } from "./access.mjs";

export const TARIFFS = {
  standard: {
    tier: "standard",
    amountRub: 990,
    passesCount: 1,
    title: "12 дней до полуночи — тариф «Дело»",
  },
  archive: {
    tier: "archive",
    amountRub: 1490,
    passesCount: 2,
    title: "12 дней до полуночи — тариф «Для двоих» (2 доступа)",
  },
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;

export function getTariff(tier) {
  return TARIFFS[String(tier ?? "").trim()] ?? null;
}

export function isValidEmail(email) {
  const value = String(email ?? "").trim();
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

export function hashOrderSecret(secret) {
  return createHash("sha256").update(String(secret), "utf8").digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function yooKassaAuthHeader(shopId, secretKey) {
  return `Basic ${Buffer.from(`${shopId}:${secretKey}`, "utf8").toString("base64")}`;
}

export async function createYooKassaPayment({
  shopId,
  secretKey,
  orderId,
  orderSecret,
  tariff,
  email,
  publicBaseUrl,
  vatCode = 1,
  taxSystemCode,
}) {
  const amountValue = `${tariff.amountRub}.00`;
  const returnUrl = `${publicBaseUrl.replace(/\/+$/u, "")}/success.html?order=${encodeURIComponent(orderId)}&s=${encodeURIComponent(orderSecret)}`;

  const payload = {
    amount: { value: amountValue, currency: "RUB" },
    capture: true,
    confirmation: { type: "redirect", return_url: returnUrl },
    description: tariff.title,
    metadata: { order_id: orderId, tier: tariff.tier },
    receipt: {
      customer: { email },
      items: [
        {
          description: tariff.title,
          quantity: "1.00",
          amount: { value: amountValue, currency: "RUB" },
          vat_code: Number(vatCode) || 1,
          payment_mode: "full_payment",
          payment_subject: "service",
        },
      ],
      ...(Number.isInteger(Number(taxSystemCode)) && Number(taxSystemCode) > 0
        ? { tax_system_code: Number(taxSystemCode) }
        : {}),
    },
  };

  const response = await fetch("https://api.yookassa.ru/v3/payments", {
    method: "POST",
    headers: {
      authorization: yooKassaAuthHeader(shopId, secretKey),
      "content-type": "application/json",
      "idempotence-key": orderId,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.id || !result?.confirmation?.confirmation_url) {
    throw new Error(`YooKassa createPayment failed (${response.status})`);
  }
  return {
    paymentId: String(result.id),
    status: String(result.status ?? "pending"),
    confirmationUrl: String(result.confirmation.confirmation_url),
  };
}

export async function fetchYooKassaPayment({ shopId, secretKey, paymentId }) {
  const response = await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`, {
    method: "GET",
    headers: {
      authorization: yooKassaAuthHeader(shopId, secretKey),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.id) {
    throw new Error(`YooKassa fetchPayment failed (${response.status})`);
  }
  return result;
}

export function createPaymentHandlers({
  shopId = process.env.YOOKASSA_SHOP_ID || "",
  secretKey = process.env.YOOKASSA_SECRET_KEY || "",
  publicBaseUrl = process.env.PUBLIC_BASE_URL || "https://midnight12case.ru",
  botUsername = process.env.TELEGRAM_BOT_USERNAME || "midnight12_case_bot",
  vatCode = Number(process.env.YOOKASSA_VAT_CODE || 1),
  taxSystemCode = process.env.YOOKASSA_TAX_SYSTEM_CODE ? Number(process.env.YOOKASSA_TAX_SYSTEM_CODE) : undefined,
  progressStore,
}) {
  const isConfigured = () => Boolean(shopId && secretKey);

  async function syncOrderWithYooKassa(order, paymentId) {
    const payment = await fetchYooKassaPayment({ shopId, secretKey, paymentId });
    const remoteStatus = String(payment.status ?? "");
    const expectedAmount = `${order.amount_rub}.00`;

    if (remoteStatus === "succeeded") {
      if (payment.amount?.currency !== "RUB" || payment.amount?.value !== expectedAmount) {
        throw new Error("YooKassa payment amount mismatch.");
      }
      const tariff = getTariff(order.tier);
      const passesCount = tariff?.passesCount ?? 1;
      const passes = Array.from({ length: passesCount }, () => {
        const token = generateAccessToken();
        return { token, tokenHash: hashAccessToken(token) };
      });
      const completed = await progressStore.completePaymentOrder({
        orderId: order.order_id,
        yookassaPaymentId: String(payment.id),
        accessToken: passes.map((p) => p.token).join(","),
        tokenHash: passes[0].tokenHash,
        passes,
      });
      return { status: "succeeded", tier: completed.tier, accessToken: completed.accessToken };
    }

    if (remoteStatus === "canceled") {
      await progressStore.markPaymentOrderCanceled(order.order_id);
      return { status: "canceled", tier: order.tier, accessToken: null };
    }

    return { status: "pending", tier: order.tier, accessToken: null };
  }

  return {
    async handleCreate(body) {
      if (!isConfigured()) {
        return { statusCode: 503, body: { ok: false, error: "payments_not_configured" } };
      }
      const tariff = getTariff(body?.tier);
      if (!tariff) {
        return { statusCode: 400, body: { ok: false, error: "invalid_tier" } };
      }
      const email = String(body?.email ?? "").trim();
      if (!isValidEmail(email)) {
        return { statusCode: 400, body: { ok: false, error: "invalid_email" } };
      }

      const orderId = randomUUID();
      const orderSecret = randomBytes(24).toString("base64url");
      const orderSecretHash = hashOrderSecret(orderSecret);

      await progressStore.createPaymentOrder({
        orderId,
        orderSecretHash,
        visit: body?.visit,
        campaign: body?.campaign,
        tier: tariff.tier,
        amountRub: tariff.amountRub,
      });

      const created = await createYooKassaPayment({
        shopId,
        secretKey,
        orderId,
        orderSecret,
        tariff,
        email,
        publicBaseUrl,
        vatCode,
        taxSystemCode,
      });
      await progressStore.attachYooKassaPaymentId(orderId, created.paymentId);

      return {
        statusCode: 200,
        body: {
          ok: true,
          orderId,
          confirmationUrl: created.confirmationUrl,
        },
      };
    },

    async handleWebhook(body) {
      if (!isConfigured()) {
        return { statusCode: 503, body: { ok: false, error: "payments_not_configured" } };
      }
      const paymentId = String(body?.object?.id ?? "").trim();
      if (!paymentId || paymentId.length > 128) {
        return { statusCode: 400, body: { ok: false, error: "invalid_payment_id" } };
      }

      const metadataOrderId = String(body?.object?.metadata?.order_id ?? "").trim();
      let order = await progressStore.getPaymentOrderByYooKassaId(paymentId);
      if (!order && UUID_PATTERN.test(metadataOrderId)) {
        order = await progressStore.getPaymentOrder(metadataOrderId);
      }
      if (!order) {
        return { statusCode: 200, body: { ok: true, ignored: true } };
      }

      if (order.status === "succeeded") {
        return { statusCode: 200, body: { ok: true, status: "succeeded" } };
      }

      const synced = await syncOrderWithYooKassa(order, paymentId);
      return { statusCode: 200, body: { ok: true, status: synced.status } };
    },

    async handleStatus(searchParams) {
      const orderId = String(searchParams.get("order") ?? "").trim();
      const orderSecret = String(searchParams.get("s") ?? "").trim();
      if (!UUID_PATTERN.test(orderId) || !SECRET_PATTERN.test(orderSecret)) {
        return { statusCode: 400, body: { ok: false, error: "invalid_order_params" } };
      }

      const order = await progressStore.getPaymentOrder(orderId);
      if (!order || !timingSafeHexEqual(hashOrderSecret(orderSecret), order.order_secret_hash)) {
        return { statusCode: 404, body: { ok: false, error: "order_not_found" } };
      }

      let status = order.status;
      let accessToken = order.access_token_plaintext;

      // If the buyer returns to /success.html before YooKassa's webhook arrives,
      // check YooKassa directly so the access link appears immediately.
      if (status === "pending" && order.yookassa_payment_id && isConfigured()) {
        const synced = await syncOrderWithYooKassa(order, order.yookassa_payment_id);
        status = synced.status;
        accessToken = synced.accessToken;
      }

      const tokens = status === "succeeded" && accessToken
        ? String(accessToken).split(",").map((t) => t.trim()).filter(Boolean)
        : [];
      const passes = tokens.map((token) => ({
        code: token,
        deepLink: buildDeepLink(botUsername, token),
      }));

      return {
        statusCode: 200,
        body: {
          ok: true,
          status,
          tier: order.tier,
          ...(passes.length > 0
            ? {
                code: passes[0].code,
                deepLink: passes[0].deepLink,
                passes,
              }
            : {}),
        },
      };
    },
  };
}
