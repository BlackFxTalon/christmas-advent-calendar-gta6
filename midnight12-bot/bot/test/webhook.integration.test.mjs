import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createBotServer } from "../server.mjs";
import { createPostgresProgressStore } from "../progress-store.mjs";
import { generateAccessToken, hashAccessToken } from "../access.mjs";

// In-memory PostgreSQL stand-in: receipts, players and case progress share
// one transactional snapshot, so ROLLBACK can be asserted end-to-end.
function createIntegrationPool({ missingEvidenceViewsTable = false, accessPasses = [] } = {}) {
  const state = {
    receipts: new Map(),
    players: new Set(),
    progress: new Map(),
    views: new Set(),
    passes: new Map(
      accessPasses.map((pass) => [
        pass.tokenHash,
        {
          id: pass.id ?? 1,
          tier: pass.tier ?? "standard",
          status: pass.status ?? "issued",
          redeemed_by_telegram_user_id: pass.redeemedBy ?? null,
          expires_at: pass.expiresAt ?? null,
        },
      ]),
    ),
  };
  let snapshot = null;
  let savepointSnapshot = null;
  let inTx = false;
  let txAborted = false;
  let failNextProgressInsert = false;

  const cloneState = () => ({
    receipts: new Map([...state.receipts].map(([key, value]) => [key, structuredClone(value)])),
    players: new Set(state.players),
    progress: new Map([...state.progress].map(([key, value]) => [key, structuredClone(value)])),
    views: new Set(state.views),
    passes: new Map([...state.passes].map(([key, value]) => [key, structuredClone(value)])),
  });
  const restoreState = (saved) => {
    state.receipts = saved.receipts;
    state.players = saved.players;
    state.progress = saved.progress;
    state.views = saved.views;
    state.passes = saved.passes;
  };
  const progressKey = (playerId, caseId) => `${playerId}:${caseId}`;
  const rowFor = (playerId, caseId) => state.progress.get(progressKey(playerId, caseId)) ?? null;

  function applyIssued(playerId, caseId) {
    const key = progressKey(playerId, caseId);
    let row = state.progress.get(key);
    if (!row) {
      row = {
        case_id: Number(caseId),
        status: "in_progress",
        attempts_count: 0,
        hints_used: 0,
        started_at: "2026-12-20T09:00:00.000Z",
        completed_at: null,
      };
      state.progress.set(key, row);
    } else if (row.status !== "completed") {
      row.status = "in_progress";
    }
    return { ...row };
  }

  async function query(sql, values = []) {
    const statement = String(sql).replace(/\s+/gu, " ").trim();

    if (statement === "BEGIN") {
      inTx = true;
      txAborted = false;
      snapshot = cloneState();
      savepointSnapshot = null;
      return { rows: [] };
    }
    if (statement.startsWith("SAVEPOINT ")) {
      if (!inTx) {
        const err = new Error("SAVEPOINT can only be used in transaction blocks");
        err.code = "25P01";
        throw err;
      }
      savepointSnapshot = cloneState();
      return { rows: [] };
    }
    if (statement.startsWith("RELEASE SAVEPOINT ")) {
      savepointSnapshot = null;
      return { rows: [] };
    }
    if (statement.startsWith("ROLLBACK TO SAVEPOINT ")) {
      if (savepointSnapshot) restoreState(savepointSnapshot);
      txAborted = false;
      return { rows: [] };
    }
    if (statement === "COMMIT") {
      if (txAborted) {
        const err = new Error("current transaction is aborted");
        err.code = "25P02";
        throw err;
      }
      inTx = false;
      snapshot = null;
      savepointSnapshot = null;
      return { rows: [] };
    }
    if (statement === "ROLLBACK") {
      if (snapshot) restoreState(snapshot);
      inTx = false;
      txAborted = false;
      snapshot = null;
      savepointSnapshot = null;
      return { rows: [] };
    }
    if (txAborted) {
      const err = new Error("current transaction is aborted, commands ignored until end of transaction block");
      err.code = "25P02";
      throw err;
    }

    if (statement.startsWith("INSERT INTO bot_players") || statement.startsWith("INSERT INTO public.bot_players")) {
      state.players.add(String(values[0]));
      return { rows: [] };
    }

    if (statement.startsWith("INSERT INTO bot_case_progress")) {
      if (failNextProgressInsert) {
        failNextProgressInsert = false;
        throw new Error("simulated PostgreSQL failure");
      }
      const [playerId, caseId] = values;
      if (statement.includes("CASE WHEN $3 THEN 'completed'")) {
        const key = progressKey(playerId, caseId);
        const existing = state.progress.get(key);
        const correct = Boolean(values[2]);
        const row = existing ?? {
          case_id: Number(caseId),
          status: "in_progress",
          attempts_count: 0,
          hints_used: 0,
          started_at: "2026-12-20T09:00:00.000Z",
          completed_at: null,
        };
        row.attempts_count += 1;
        if (correct) {
          row.status = "completed";
          row.completed_at ??= "2026-12-20T09:05:00.000Z";
        }
        state.progress.set(key, row);
        return { rows: [{ ...row }] };
      }
      if (statement.includes("VALUES ($1, $2, 'in_progress', 0, $3")) {
        const row = applyIssued(playerId, caseId);
        row.hints_used = Math.max(row.hints_used, Number(values[2]));
        state.progress.set(progressKey(playerId, caseId), row);
        return { rows: [{ ...row }] };
      }
      return { rows: [applyIssued(playerId, caseId)] };
    }

    if (statement.startsWith("SELECT case_id, status, attempts_count, hints_used")) {
      const rows = [...state.progress.entries()]
        .filter(([key]) => key.startsWith(`${values[0]}:`))
        .map(([, row]) => ({ ...row }))
        .sort((a, b) => a.case_id - b.case_id);
      return { rows };
    }

    if (statement.startsWith("INSERT INTO public.bot_evidence_views")) {
      if (missingEvidenceViewsTable) {
        if (inTx) txAborted = true;
        const err = new Error('relation "public.bot_evidence_views" does not exist');
        err.code = "42P01";
        throw err;
      }
      const key = `${values[0]}:${values[1]}:${values[2]}`;
      state.views.add(key);
      return { rows: [] };
    }
    if (statement.startsWith("SELECT case_id, evidence_id FROM public.bot_evidence_views")) {
      if (missingEvidenceViewsTable) {
        if (inTx) txAborted = true;
        const err = new Error('relation "public.bot_evidence_views" does not exist');
        err.code = "42P01";
        throw err;
      }
      const prefix = `${values[0]}:`;
      const rows = [...state.views]
        .filter((key) => key.startsWith(prefix))
        .map((key) => {
          const [, caseId, evidenceId] = key.split(":");
          return { case_id: Number(caseId), evidence_id: evidenceId };
        });
      return { rows };
    }

    if (statement.startsWith("UPDATE public.bot_access_passes")) {
      const [tokenHash, playerId] = values;
      const pass = state.passes.get(String(tokenHash));
      if (!pass || pass.status !== "issued") return { rows: [] };
      pass.status = "active";
      pass.redeemed_by_telegram_user_id = String(playerId);
      pass.redeemed_at = "2026-12-03T12:00:00.000Z";
      return { rows: [{ id: pass.id, tier: pass.tier, expires_at: pass.expires_at }] };
    }
    if (statement.startsWith("SELECT tier, redeemed_at, expires_at FROM public.bot_access_passes")) {
      const playerId = String(values[0]);
      const found = [...state.passes.values()].find(
        (pass) => pass.status === "active" && pass.redeemed_by_telegram_user_id === playerId,
      );
      return { rows: found ? [{ tier: found.tier, redeemed_at: found.redeemed_at, expires_at: found.expires_at }] : [] };
    }
    if (statement.startsWith("SELECT status, tier, redeemed_by_telegram_user_id, expires_at FROM public.bot_access_passes")) {
      const pass = state.passes.get(String(values[0]));
      return { rows: pass ? [{ ...pass }] : [] };
    }
    if (statement.startsWith("SELECT 1 FROM public.bot_access_passes")) {
      const playerId = String(values[0]);
      const found = [...state.passes.values()].some(
        (pass) => pass.status === "active" && pass.redeemed_by_telegram_user_id === playerId,
      );
      return { rows: found ? [{ ok: 1 }] : [] };
    }

    if (statement.startsWith("INSERT INTO public.bot_update_receipts")) {
      const id = String(values[0]);
      if (state.receipts.has(id)) return { rows: [] };
      state.receipts.set(id, { actions: [], delivered_at: null });
      return { rows: [{ update_id: id }] };
    }
    if (statement.startsWith("SELECT actions, delivered_at FROM public.bot_update_receipts")) {
      const receipt = state.receipts.get(String(values[0]));
      return { rows: receipt ? [structuredClone(receipt)] : [] };
    }
    if (statement.startsWith("UPDATE public.bot_update_receipts SET actions = $2::jsonb")) {
      const receipt = state.receipts.get(String(values[0]));
      if (receipt) receipt.actions = JSON.parse(values[1]);
      return { rows: [], rowCount: receipt ? 1 : 0 };
    }
    if (statement.startsWith("UPDATE public.bot_update_receipts SET delivered_at")) {
      const receipt = state.receipts.get(String(values[0]));
      if (receipt) {
        receipt.delivered_at ??= "2026-12-20T09:06:00.000Z";
        receipt.actions = [];
      }
      return { rows: [], rowCount: receipt ? 1 : 0 };
    }

    throw new Error(`Unexpected mock SQL: ${statement}`);
  }

  return {
    query,
    async connect() {
      return { query, release() {} };
    },
    async end() {},
    failNextProgressInsert() {
      failNextProgressInsert = true;
    },
    progressRow(playerId, caseId) {
      const row = rowFor(String(playerId), caseId);
      return row ? { ...row } : null;
    },
    receiptCount() {
      return state.receipts.size;
    },
    progressCount() {
      return state.progress.size;
    },
  };
}

function telegramUpdate(updateId, text = "/case 1") {
  return {
    update_id: updateId,
    message: {
      message_id: updateId + 100,
      chat: { id: 42, type: "private" },
      from: { id: 1001 },
      text,
    },
  };
}

function createResponseRecorder() {
  const chunks = [];
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const response = {
    statusCode: 200,
    headers: {},
    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      Object.assign(this.headers, headers);
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk));
      finish();
    },
    on() {},
  };
  return { response, finished, text: () => Buffer.concat(chunks).toString("utf8") };
}

// The sandbox forbids loopback TCP, so the webhook is exercised through the
// real Node request listener with streamed mock requests. Routing, secret
// validation, JSON parsing, transaction handling and dispatch all run.
async function startServer(pool, overrides = {}) {
  const server = createBotServer({
    token: "test-token",
    webhookSecret: "test-secret",
    previewMode: true,
    timeZone: "UTC",
    progressStore: createPostgresProgressStore({ pool }),
    ...overrides,
  });
  const handler = server.listeners("request")[0];

  async function request({ method = "POST", path = "/telegram/webhook", headers = {}, body } = {}) {
    const payload = body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
    const requestStream = Readable.from(payload);
    requestStream.method = method;
    requestStream.url = path;
    requestStream.headers = headers;
    const recorder = createResponseRecorder();
    handler(requestStream, recorder.response);
    await recorder.finished;
    const text = recorder.text();
    return {
      status: recorder.response.statusCode,
      body: text ? JSON.parse(text) : null,
    };
  }

  return {
    server,
    request,
    async close() {},
  };
}

function installTelegramMock() {
  const calls = [];
  let failNextSendMessage = false;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (!target.includes("api.telegram.org")) {
      return originalFetch(url, init);
    }
    const method = target.split("/").pop();
    const call = { method, init, failed: false };
    calls.push(call);
    if (failNextSendMessage && method === "sendMessage") {
      failNextSendMessage = false;
      call.failed = true;
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: calls.length } }) };
  };

  return {
    calls,
    failNextSendMessage() {
      failNextSendMessage = true;
    },
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

async function postUpdate(app, update, secret = "test-secret") {
  return app.request({
    method: "POST",
    path: "/telegram/webhook",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
    },
    body: update,
  });
}

test("HTTP webhook: секрет, выдача дела, фото и дедупликация update_id", async (t) => {
  const pool = createIntegrationPool();
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  const health = await app.request({ method: "GET", path: "/health", headers: {} });
  assert.equal(health.status, 200);
  assert.equal(health.body.service, "12-days-telegram-bot");

  const forbidden = await postUpdate(app, telegramUpdate(1), "wrong-secret");
  assert.equal(forbidden.status, 403);

  const first = await postUpdate(app, telegramUpdate(2));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, duplicate: false });
  assert.deepEqual(telegram.calls.map((call) => call.method), ["sendVideo", "sendVoice", "sendPhoto", "sendMessage"]);
  const messageCall = telegram.calls.find((call) => call.method === "sendMessage");
  const messagePayload = JSON.parse(messageCall.init.body);
  assert.match(messagePayload.text, /ДЕЛО № 01/u);
  assert.equal(messagePayload.chat_id, 42);
  assert.equal(messagePayload.reply_markup.inline_keyboard[0][0].callback_data, "hint:1:1");
  const photoCall = telegram.calls.find((call) => call.method === "sendPhoto");
  const photoForm = photoCall.init.body;
  assert.ok(photoForm instanceof FormData);
  assert.equal(photoForm.get("caption"), "Улики к делу №01");
  assert.equal(pool.progressRow(1001, 1).status, "in_progress");

  const beforeDuplicate = telegram.calls.length;
  const duplicate = await postUpdate(app, telegramUpdate(2));
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, { ok: true, duplicate: true });
  assert.equal(telegram.calls.length, beforeDuplicate, "дубликат не должен отправлять сообщения повторно");
  assert.equal(pool.progressRow(1001, 1).attempts_count, 0);
});

test("HTTP webhook: сбой Telegram оставляет receipt и повторяет actions", async (t) => {
  const pool = createIntegrationPool();
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  telegram.failNextSendMessage();
  const failed = await postUpdate(app, telegramUpdate(10));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { ok: false, error: "processing_failed" });
  assert.equal(pool.receiptCount(), 1);

  const retry = await postUpdate(app, telegramUpdate(10));
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, { ok: true, duplicate: true });
  const sentTexts = telegram.calls
    .filter((call) => call.method === "sendMessage" && !call.failed)
    .map((call) => JSON.parse(call.init.body).text);
  assert.equal(sentTexts.filter((text) => /ДЕЛО № 01/u.test(text)).length, 1, "дело должно быть отправлено ровно один раз");
});

test("HTTP webhook: ошибка БД откатывает receipt, повтор обрабатывает update заново", async (t) => {
  const pool = createIntegrationPool();
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  pool.failNextProgressInsert();
  const failed = await postUpdate(app, telegramUpdate(20));
  assert.equal(failed.status, 500);
  assert.equal(pool.receiptCount(), 0, "receipt должен откатиться вместе с прогрессом");
  assert.equal(pool.progressCount(), 0);

  const retry = await postUpdate(app, telegramUpdate(20));
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, { ok: true, duplicate: false });
  assert.equal(pool.receiptCount(), 1);
  assert.equal(pool.progressRow(1001, 1).status, "in_progress");
});

test("HTTP webhook: ответ на дело 08 через HTTP даёт строгую проверку и прогресс", async (t) => {
  const pool = createIntegrationPool();
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  const issued = await postUpdate(app, telegramUpdate(30, "/case 8"));
  assert.equal(issued.status, 200);
  const caseMsgCall = telegram.calls.find((call) => call.method === "sendMessage");
  const caseText = JSON.parse(caseMsgCall.init.body).text;
  assert.match(caseText, /ДЕЛО № 08/u);

  const replyUpdate = (updateId, text) => ({
    update_id: updateId,
    message: {
      message_id: updateId + 100,
      chat: { id: 42, type: "private" },
      from: { id: 1001 },
      text,
      reply_to_message: { message_id: 130, text: caseText },
    },
  });

  const invalid = await postUpdate(app, replyUpdate(31, "2346"));
  assert.equal(invalid.status, 200);
  assert.match(JSON.parse(telegram.calls.at(-1).init.body).text, /строгий формат чч:мм/u);
  assert.equal(pool.progressRow(1001, 8).attempts_count, 0);

  const trap = await postUpdate(app, replyUpdate(32, "23:42"));
  assert.equal(trap.status, 200);
  assert.match(JSON.parse(telegram.calls.at(-1).init.body).text, /время на кадре/u);
  assert.equal(pool.progressRow(1001, 8).attempts_count, 1);

  const correct = await postUpdate(app, replyUpdate(33, "23:46"));
  assert.equal(correct.status, 200);
  assert.match(JSON.parse(telegram.calls.at(-1).init.body).text, /Кадр снят в 23:46/u);
  assert.equal(pool.progressRow(1001, 8).status, "completed");
  assert.equal(pool.progressRow(1001, 8).attempts_count, 2);
});

test("HTTP webhook: /archive → карточка дела → улика через editMessage и фото", async (t) => {
  const pool = createIntegrationPool();
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  await postUpdate(app, telegramUpdate(40, "/case 1"));

  const archive = await postUpdate(app, telegramUpdate(41, "/archive"));
  assert.equal(archive.status, 200);
  const archiveText = JSON.parse(telegram.calls.at(-1).init.body).text;
  assert.match(archiveText, /АРХИВ РАССЛЕДОВАНИЯ/u);
  assert.match(archiveText, /Открыто дел: 1 из 12/u);

  const callbackUpdate = (updateId, data, messageId) => ({
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: 1001 },
      data,
      message: { message_id: messageId, chat: { id: 42, type: "private" } },
    },
  });

  const caseView = await postUpdate(app, callbackUpdate(42, "ar:c:1:all:0", 141));
  assert.equal(caseView.status, 200);
  assert.deepEqual(telegram.calls.slice(-2).map((call) => call.method), ["answerCallbackQuery", "editMessageText"]);
  const editPayload = JSON.parse(telegram.calls.at(-1).init.body);
  assert.equal(editPayload.message_id, 141);
  assert.match(editPayload.text, /ДЕЛО 01 · ПЯТЬ МИНУТ ТИШИНЫ/u);
  assert.match(editPayload.text, /· новое/u);

  const evidence = await postUpdate(app, callbackUpdate(43, "ar:e:1:a:all:0", 141));
  assert.equal(evidence.status, 200);
  assert.deepEqual(telegram.calls.slice(-2).map((call) => call.method), ["answerCallbackQuery", "sendPhoto"]);
  const photoForm = telegram.calls.at(-1).init.body;
  assert.match(photoForm.get("caption"), /ВЫГРУЗКА МУЗЫКАЛЬНОГО СЕРВЕРА/u);
  assert.match(photoForm.get("caption"), /23:36:00/u);
  assert.match(photoForm.get("reply_markup"), /ar:c:1:all:0/u);

  await postUpdate(app, callbackUpdate(44, "ar:c:1:all:0", 141));
  const reopenedCaseText = JSON.parse(telegram.calls.at(-1).init.body).text;
  assert.match(reopenedCaseText, /1\. ВЫГРУЗКА МУЗЫКАЛЬНОГО СЕРВЕРА\n2\. ПРИМЕЧАНИЕ ТЕХНИКА · новое/u);
  assert.doesNotMatch(reopenedCaseText, /1\. ВЫГРУЗКА МУЗЫКАЛЬНОГО СЕРВЕРА · новое/u);
});

test("HTTP webhook: архив работает через SAVEPOINT даже без миграции 005 и с возвратом из фото", async (t) => {
  const pool = createIntegrationPool({ missingEvidenceViewsTable: true });
  const telegram = installTelegramMock();
  const app = await startServer(pool);
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  await postUpdate(app, telegramUpdate(50, "/case 1"));

  const caseView = await postUpdate(app, {
    update_id: 51,
    callback_query: {
      id: "cb-51",
      from: { id: 1001 },
      data: "ar:c:1:all:0",
      message: { message_id: 150, chat: { id: 42, type: "private" }, text: "АРХИВ" },
    },
  });
  assert.equal(caseView.status, 200);
  assert.equal(telegram.calls.at(-1).method, "editMessageText");

  const evidence = await postUpdate(app, {
    update_id: 52,
    callback_query: {
      id: "cb-52",
      from: { id: 1001 },
      data: "ar:e:1:a:all:0",
      message: { message_id: 150, chat: { id: 42, type: "private" }, text: "ДЕЛО 01" },
    },
  });
  assert.equal(evidence.status, 200);
  assert.equal(telegram.calls.at(-1).method, "sendPhoto");

  const backFromPhoto = await postUpdate(app, {
    update_id: 53,
    callback_query: {
      id: "cb-53",
      from: { id: 1001 },
      data: "ar:c:1:all:0",
      message: {
        message_id: 152,
        chat: { id: 42, type: "private" },
        photo: [{ file_id: "card-1" }],
        caption: "Дело 01 · ВЫГРУЗКА МУЗЫКАЛЬНОГО СЕРВЕРА",
      },
    },
  });
  assert.equal(backFromPhoto.status, 200);
  assert.deepEqual(telegram.calls.slice(-2).map((call) => call.method), ["answerCallbackQuery", "sendMessage"]);
  assert.match(JSON.parse(telegram.calls.at(-1).init.body).text, /ДЕЛО 01/u);
});

test("HTTP webhook: демо-дело №01 бесплатно, доступ к №02 открывается после /start p_<token>", async (t) => {
  const token = generateAccessToken();
  const pool = createIntegrationPool({
    accessPasses: [{ id: 1, tokenHash: hashAccessToken(token), tier: "standard", status: "issued" }],
  });
  const telegram = installTelegramMock();
  const app = await startServer(pool, {
    previewMode: false,
    requireAccess: true,
    paymentUrl: "https://example.com/buy",
    getNow: () => new Date("2026-12-03T12:00:00Z"),
  });
  t.after(async () => {
    telegram.restore();
    await app.close();
  });

  const demo = await postUpdate(app, telegramUpdate(60, "/today"));
  assert.equal(demo.status, 200);
  const case01MsgCall = telegram.calls.find((call) => call.method === "sendMessage");
  const case01Text = JSON.parse(case01MsgCall.init.body).text;
  assert.match(case01Text, /ДЕЛО № 01/u);

  const solved = await postUpdate(app, {
    update_id: 61,
    message: {
      message_id: 161,
      chat: { id: 42, type: "private" },
      from: { id: 1001 },
      text: "23:30:55",
      reply_to_message: { message_id: 160, text: case01Text, from: { id: 999, is_bot: true } },
    },
  });
  assert.equal(solved.status, 200);
  assert.equal(pool.progressRow(1001, 1).status, "completed");

  const paywall = await postUpdate(app, telegramUpdate(62, "/today"));
  assert.equal(paywall.status, 200);
  const paywallText = JSON.parse(telegram.calls.at(-1).init.body).text;
  assert.match(paywallText, /дело №02/u);
  const keyboard = JSON.parse(telegram.calls.at(-1).init.body).reply_markup.inline_keyboard;
  assert.equal(keyboard[0][0].url, "https://example.com/buy");

  const beforeActivateCount = telegram.calls.length;
  const activated = await postUpdate(app, telegramUpdate(63, `/start ${token}`));
  assert.equal(activated.status, 200);
  const activateMessages = telegram.calls
    .slice(beforeActivateCount)
    .filter((call) => call.method === "sendMessage")
    .map((call) => JSON.parse(call.init.body).text);
  assert.match(activateMessages[0], /активирован/u);
  assert.match(activateMessages.at(-1), /ДЕЛО № 02/u);

  const case02 = await postUpdate(app, telegramUpdate(64, "/today"));
  assert.equal(case02.status, 200);
  const case02Message = telegram.calls.slice(-2).find((call) => call.method === "sendMessage");
  assert.match(JSON.parse(case02Message.init.body).text, /ДЕЛО № 02/u);
});

test("путь от вопроса до оплаты без отправки вложений при старте", async (t) => {
  const telegram = installTelegramMock();
  const events = [];
  const app = await startServer(createIntegrationPool(), {
    previewMode: false, requireAccess: true, paymentUrl: "https://example.com/#prices",
    track: (action) => { if (action.event) events.push(action.event); },
  });
  t.after(async () => { telegram.restore(); await app.close(); });
  const start = telegramUpdate(100, "/start src_ig_reel01");
  await postUpdate(app, start);
  await postUpdate(app, start);
  assert.deepEqual(telegram.calls.map(c => c.method), ["sendMessage"]);
  const first = JSON.parse(telegram.calls[0].init.body);
  const data = first.reply_markup.inline_keyboard[0][0].callback_data;
  await postUpdate(app, { update_id: 101, callback_query: {
    id: "ev", data, message: {chat: start.message.chat, message_id: 500}, from: start.message.from,
  } });
  assert.deepEqual(telegram.calls.slice(1).map(c => c.method), ["answerCallbackQuery","sendVideo","sendVoice","sendPhoto"]);
  const caption = telegram.calls.at(-1).init.body.get("caption");
  for (const [id, text] of [[102,"23.30.55"], [103,"23:30:55"]]) {
    const update = telegramUpdate(id, text);
    update.message.reply_to_message = {from:{is_bot:true}, caption};
    assert.equal((await postUpdate(app, update)).status, 200);
  }
  assert.deepEqual(events, ["question","evidence","invalid_format","solved","paywall"]);
  const result = JSON.parse(telegram.calls.at(-3).init.body);
  const share = new URL(result.reply_markup.inline_keyboard[0][0].url);
  assert.match(share.searchParams.get("text"), /Попыток — 1\. Подсказок — 0\./u);
  const buttons = JSON.parse(telegram.calls.at(-1).init.body).reply_markup.inline_keyboard;
  assert.equal(buttons[0][0].url, "https://example.com/?tier=standard#prices");
  assert.equal(buttons[1][0].url, "https://example.com/?tier=archive#prices");
});
