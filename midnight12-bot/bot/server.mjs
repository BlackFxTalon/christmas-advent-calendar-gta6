import { telegramFetch, TelegramFormData } from "./telegram-transport.mjs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFunnelTracker, validRef } from "./stats.mjs";
import { handleUpdate } from "./engine.mjs";
import { createPostgresProgressStore } from "./progress-store.mjs";
import { createPaymentHandlers } from "./payments.mjs";
import { runNotificationTick } from "./notifications.mjs";

const botDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(botDir, "..");
const maxBodyBytes = 1024 * 1024;

function constantTimeEqual(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function callTelegram(method, payload, token) {
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(`Telegram ${method} failed (${response.status})`);
  }
  return result;
}

async function sendPhoto(action, token) {
  const filePath = resolve(projectRoot, action.filePath);
  const fileBytes = await readFile(filePath);
  const form = new TelegramFormData();
  form.append("chat_id", String(action.chatId));
  form.append("photo", new Blob([fileBytes], { type: "image/png" }), basename(filePath));
  if (action.caption) form.append("caption", action.caption);
  if (action.replyMarkup) form.append("reply_markup", JSON.stringify(action.replyMarkup));
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram sendPhoto failed (${response.status})`);
  return result;
}

async function sendVoice(action, token) {
  const filePath = resolve(projectRoot, action.filePath);
  const fileBytes = await readFile(filePath);
  const form = new TelegramFormData();
  form.append("chat_id", String(action.chatId));
  form.append("voice", new Blob([fileBytes], { type: "audio/ogg" }), basename(filePath));
  if (action.caption) form.append("caption", action.caption);
  if (action.replyMarkup) form.append("reply_markup", JSON.stringify(action.replyMarkup));
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/sendVoice`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(25_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram sendVoice failed (${response.status})`);
  return result;
}

async function sendVideo(action, token) {
  const filePath = resolve(projectRoot, action.filePath);
  const fileBytes = await readFile(filePath);
  const form = new TelegramFormData();
  form.append("chat_id", String(action.chatId));
  form.append("video", new Blob([fileBytes], { type: "video/mp4" }), basename(filePath));
  form.append("supports_streaming", "true");
  if (action.caption) form.append("caption", action.caption);
  if (action.replyMarkup) form.append("reply_markup", JSON.stringify(action.replyMarkup));
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/sendVideo`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(45_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram sendVideo failed (${response.status})`);
  return result;
}

async function editMessage(action, token) {
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: action.chatId,
      message_id: action.messageId,
      text: action.text,
      ...(action.replyMarkup ? { reply_markup: action.replyMarkup } : {}),
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 400 && /message is not modified/iu.test(result?.description ?? "")) {
    return result;
  }
  if (response.status === 400 && /there is no text in the message to edit/iu.test(result?.description ?? "")) {
    return callTelegram("sendMessage", {
      chat_id: action.chatId,
      text: action.text,
      ...(action.replyMarkup ? { reply_markup: action.replyMarkup } : {}),
      disable_web_page_preview: true,
    }, token);
  }
  if (!response.ok || !result?.ok) {
    throw new Error(`Telegram editMessageText failed (${response.status})`);
  }
  return result;
}

async function dispatch(actions, token, track, received) {
  for (const action of actions) {
    if (action.type === "callbackAck") {
      await callTelegram("answerCallbackQuery", {
        callback_query_id: action.callbackQueryId,
        ...(action.text ? { text: action.text } : {}),
      }, token);
    } else if (action.type === "editMessage") {
      await editMessage(action, token);
    } else if (action.type === "photo") {
      await sendPhoto(action, token);
    } else if (action.type === "voice") {
      await sendVoice(action, token);
    } else if (action.type === "video") {
      await sendVideo(action, token);
    } else if (action.type === "message") {
      await callTelegram("sendMessage", {
        chat_id: action.chatId,
        text: action.text,
        ...(action.replyMarkup ? { reply_markup: action.replyMarkup } : {}),
        disable_web_page_preview: true,
      }, token);
    }
    track?.(action, received);
  }
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export function createBotServer({
  token = process.env.TELEGRAM_BOT_TOKEN,
  webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET,
  previewMode = process.env.BOT_PREVIEW_MODE === "1",
  requireAccess = process.env.BOT_REQUIRE_ACCESS === "1",
  paymentUrl = process.env.PAYMENT_URL || "",
  timeZone = process.env.BOT_TIME_ZONE || "Europe/Moscow",
  getNow = () => new Date(),
  track = process.env.BOT_SALES_STATS === "1" ? createFunnelTracker() : undefined,
  yooKassaShopId = process.env.YOOKASSA_SHOP_ID || "",
  yooKassaSecretKey = process.env.YOOKASSA_SECRET_KEY || "",
  publicBaseUrl = process.env.PUBLIC_BASE_URL || "https://midnight12case.ru",
  botUsername = process.env.TELEGRAM_BOT_USERNAME || "midnight12_case_bot",
  vatCode = Number(process.env.YOOKASSA_VAT_CODE || 1),
  taxSystemCode = process.env.YOOKASSA_TAX_SYSTEM_CODE ? Number(process.env.YOOKASSA_TAX_SYSTEM_CODE) : undefined,
  progressStore,
} = {}) {
  if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in the server environment.");
  if (!webhookSecret || !/^[A-Za-z0-9_-]{1,256}$/u.test(webhookSecret)) {
    throw new Error("Set TELEGRAM_WEBHOOK_SECRET (1–256 characters: letters, digits, _ or -).");
  }
  const store = progressStore ?? createPostgresProgressStore();
  const payments = createPaymentHandlers({
    shopId: yooKassaShopId,
    secretKey: yooKassaSecretKey,
    publicBaseUrl,
    botUsername,
    vatCode,
    taxSystemCode,
    progressStore: store,
  });

  return createServer(async (request, response) => {
    const received = Date.now();
    const parsedUrl = new URL(request.url, "http://localhost");
    const pathname = parsedUrl.pathname;
    if (request.method === "GET" && pathname === "/health") {
      return sendJson(response, 200, { ok: true, service: "12-days-telegram-bot" });
    }
    if (request.method === "POST" && pathname === "/payments/visit") {
      try {
        const body = await readJsonBody(request);
        await store.recordPricesVisit?.(body?.visit);
        if (validRef(body?.visit)) {
          const tier = ["standard", "archive"].includes(body.tier) ? body.tier : "overview";
          track?.({ event: "prices_" + tier }, received);
        }
        return sendJson(response, 200, { ok: true });
      } catch {
        return sendJson(response, 400, { ok: false });
      }
    }
    if (request.method === "POST" && pathname === "/payments/create") {
      try {
        const body = await readJsonBody(request);
        const res = await payments.handleCreate(body);
        return sendJson(response, res.statusCode, res.body);
      } catch (error) {
        const status = error instanceof SyntaxError ? 400 : 500;
        console.error(`Payment creation failed (${error?.code ?? error?.name ?? "Error"}).`);
        return sendJson(response, status, { ok: false, error: status === 400 ? "invalid_json" : "payment_create_failed" });
      }
    }
    if (request.method === "POST" && pathname === "/payments/yookassa/webhook") {
      try {
        const body = await readJsonBody(request);
        const res = await payments.handleWebhook(body);
        return sendJson(response, res.statusCode, res.body);
      } catch (error) {
        const status = error instanceof SyntaxError ? 400 : 500;
        console.error(`YooKassa webhook failed (${error?.code ?? error?.name ?? "Error"}).`);
        return sendJson(response, status, { ok: false, error: status === 400 ? "invalid_json" : "payment_webhook_failed" });
      }
    }
    if (request.method === "GET" && pathname === "/payments/status") {
      try {
        const res = await payments.handleStatus(parsedUrl.searchParams);
        return sendJson(response, res.statusCode, res.body);
      } catch (error) {
        console.error(`Payment status check failed (${error?.code ?? error?.name ?? "Error"}).`);
        return sendJson(response, 500, { ok: false, error: "payment_status_failed" });
      }
    }
    if (request.method !== "POST" || pathname !== "/telegram/webhook") {
      return sendJson(response, 404, { ok: false, error: "not_found" });
    }
    if (!constantTimeEqual(request.headers["x-telegram-bot-api-secret-token"], webhookSecret)) {
      return sendJson(response, 403, { ok: false, error: "forbidden" });
    }

    try {
      const update = await readJsonBody(request);
      if (!update || typeof update !== "object" || Array.isArray(update)
        || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
        return sendJson(response, 400, { ok: false, error: "invalid_update_id" });
      }
      const result = await store.processUpdate(
        update.update_id,
        (transactionStore) => handleUpdate(update, {
          now: getNow(),
          previewMode,
          requireAccess,
          paymentUrl,
          timeZone,
          progressStore: transactionStore,
        }),
      );
      await dispatch(result.actions, token, track, received);
      await store.markUpdateDelivered(update.update_id);
      return sendJson(response, 200, { ok: true, duplicate: result.duplicate });
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : 500;
      console.error(`Webhook processing failed (${error?.code ?? error?.name ?? "Error"}).`);
      return sendJson(response, status, { ok: false, error: status === 400 ? "invalid_json" : "processing_failed" });
    }
  });
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const progressStore = createPostgresProgressStore();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const timeZone = process.env.BOT_TIME_ZONE || "Europe/Moscow";
  const paymentUrl = process.env.PAYMENT_URL || "";
  const requireAccess = process.env.BOT_REQUIRE_ACCESS === "1";
  const server = createBotServer({ progressStore });
  const port = Number(process.env.PORT || 8080);
  server.listen(port, "0.0.0.0", () => {
    console.log(`Telegram webhook adapter listening on port ${port}`);
  });

  const pollIntervalMs = Number(process.env.BOT_NOTIFY_INTERVAL_MS || 10 * 60 * 1000);
  const runTick = () => {
    runNotificationTick({
      progressStore,
      sendAction: (action) => dispatch([action], token),
      timeZone,
      paymentUrl,
      requireAccess,
    })
      .then((res) => {
        if (res.sent > 0 || res.blocked > 0) {
          console.log(`Notifications tick: checked=${res.checked}, sent=${res.sent}, blocked=${res.blocked}`);
        }
      })
      .catch((err) => {
        console.error(`Notifications tick failed (${err?.code ?? err?.name ?? "Error"}).`);
      });
  };
  const notifyTimer = setInterval(runTick, pollIntervalMs);
  notifyTimer.unref();

  const shutdown = () => {
    clearInterval(notifyTimer);
    server.close(() => {
      progressStore.close().catch(() => { process.exitCode = 1; });
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
