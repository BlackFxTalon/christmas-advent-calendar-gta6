import test from "node:test";
import assert from "node:assert/strict";
import {
  handleUpdate,
  getAvailableCaseId,
  getMaxUnlockedCaseId,
  getPersonalUnlockedCaseId,
  isCorrectAnswer,
  evaluateAnswer,
} from "../engine.mjs";
import { CASES } from "../cases.mjs";
import { createPostgresProgressStore } from "../progress-store.mjs";

function message(text, extras = {}) {
  return { message: { chat: { id: 42, type: "private" }, from: { id: 1001 }, text, ...extras } };
}

function createMemoryProgressStore() {
  const rows = new Map();
  const keyFor = (playerId, caseId) => `${playerId}:${caseId}`;
  const rowFor = (playerId, caseId) => {
    const key = keyFor(playerId, caseId);
    let row = rows.get(key);
    if (!row) {
      row = {
        case_id: Number(caseId),
        status: "in_progress",
        attempts_count: 0,
        hints_used: 0,
        started_at: new Date().toISOString(),
        completed_at: null,
      };
      rows.set(key, row);
    }
    return row;
  };

  return {
    async markCaseIssued(playerId, caseId) {
      return rowFor(playerId, caseId);
    },
    async recordHint(playerId, caseId, step) {
      const row = rowFor(playerId, caseId);
      row.hints_used = Math.max(row.hints_used, Number(step));
      return row;
    },
    async recordAttempt(playerId, caseId, isCorrect) {
      const row = rowFor(playerId, caseId);
      row.attempts_count += 1;
      if (isCorrect) {
        row.status = "completed";
        row.completed_at ??= new Date().toISOString();
      }
      return row;
    },
    async getProgress(playerId) {
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(`${playerId}:`))
        .map(([, row]) => ({ ...row }))
        .sort((a, b) => a.case_id - b.case_id);
    },
    snapshot(playerId, caseId) {
      const row = rows.get(keyFor(playerId, caseId));
      return row ? { ...row } : null;
    },
  };
}

async function run(update, options = {}) {
  return handleUpdate(update, {
    progressStore: createMemoryProgressStore(),
    ...options,
  });
}

test("календарь выдаёт дела 1–12 на 20–31 декабря", () => {
  for (let day = 20; day <= 31; day += 1) {
    const date = new Date(`2026-12-${day}T12:00:00Z`);
    assert.equal(getAvailableCaseId(date, "UTC"), day - 19);
  }
  assert.equal(getAvailableCaseId(new Date("2026-12-19T12:00:00Z"), "UTC"), null);
  assert.equal(getAvailableCaseId(new Date("2027-01-01T12:00:00Z"), "UTC"), null);
});

test("каталог содержит 12 дел с последовательными номерами и полным набором полей", () => {
  assert.equal(CASES.length, 12);
  CASES.forEach((item, index) => {
    assert.equal(item.id, index + 1);
    assert.equal(item.date.month, 12);
    assert.equal(item.date.day, 20 + index);
    assert.equal(item.hints.length, 3);
    assert.ok(item.answers.length > 0);
    assert.ok(item.prompt.length > 0);
    assert.ok(item.materials.length > 0);
    assert.ok(item.correct.length > 0);
    assert.ok(item.incorrect.length > 0);
  });
});

test("каждое дело принимает свой канонический ответ", () => {
  for (const item of CASES) {
    assert.equal(isCorrectAnswer(item.id, item.answers[0]), true, `дело №${item.id}`);
  }
});

test("первое сообщение содержит вопрос, улики отправляются только по кнопке", async () => {
  const progressStore = createMemoryProgressStore();
  const tap = () => run({ callback_query: {
    id: "ev", data: "evidence:1", from: { id: 1001 }, message: message("").message,
  } }, { progressStore });
  assert.equal((await tap()).length, 1);
  const items = await run(message("/start src_ig_reel01"), { progressStore });
  assert.equal(items.length, 1);
  assert.match(items[0].text, /Во сколько началась запись/u);
  assert.deepEqual(items[0].replyMarkup.inline_keyboard.flat().map(b => b.callback_data), ["evidence:1", "hint:1:1", "help"]);
  const [, ...media] = await tap();
  assert.deepEqual(media.map(a => a.type), ["video","voice","photo"]);
  for (const caption of [...media.map(a => a.caption), "🎙 Запись с автоответчика Лины · обрыв в 23:36:00", "🕶 Входящее видео · Анонимный информатор"]) {
    const store = createMemoryProgressStore();
    await run(message("/start"), {progressStore: store});
    const reply = message("23:30:55", { reply_to_message: { from: { is_bot: true }, caption } });
    assert.equal((await run(reply, { progressStore: store }))[0].event, "solved");
    assert.equal(store.snapshot("1001", 1).status, "completed");
  }
});

test("вызов друга после решения содержит результат без разгадки и доступен повторно из /progress", async () => {
  const progressStore = createMemoryProgressStore();
  const send = async text => (await run(message(text), { progressStore, requireAccess: true }))[0];
  await send("/start");
  assert.equal((await send("/progress")).replyMarkup, undefined);
  await send("/hint 1");
  await send("23.30.55");
  assert.equal((await send("23:36")).replyMarkup, undefined);
  const solved = await send("23:30:55");
  const button = solved.replyMarkup.inline_keyboard[0][0];
  assert.equal(button.text, "🏆 Вызвать друга");
  const share = new URL(button.url);
  assert.equal(share.origin + share.pathname, "https://t.me/share/url");
  assert.equal(share.searchParams.get("url"), "https://t.me/midnight12_case_bot?start=src_friend_case01");
  const text = share.searchParams.get("text");
  assert.match(text, /Попыток — 2\. Подсказок — 1\./u);
  assert.doesNotMatch(text, /23:30|23:31|1001|funnel_ref/);
  assert.deepEqual((await send("/progress")).replyMarkup, solved.replyMarkup);
});

test("/case 1 выдаётся в тестовом режиме с видео-брифингом, аудиоуликой, карточкой и текстом", async () => {
  const store = createMemoryProgressStore();
  const actions = await handleUpdate(message("/case 1"), { previewMode: true, progressStore: store });
  assert.equal(actions.length, 4);
  assert.equal(actions[0].type, "video");
  assert.match(actions[0].filePath, /case-01-briefing\.mp4$/u);
  assert.equal(actions[1].type, "voice");
  assert.match(actions[1].filePath, /case-01-voicemail\.ogg$/u);
  assert.equal(actions[2].type, "photo");
  assert.match(actions[2].filePath, /case-01-evidence\.png$/u);
  assert.equal(actions[3].type, "message");
  assert.match(actions[3].text, /ДЕЛО № 01/u);
  assert.equal(store.snapshot("1001", 1).status, "in_progress");
});

test("тестовая ручная выдача закрыта вне preview mode", async () => {
  const [reply] = await run(message("/case 1"), { previewMode: false });
  assert.match(reply.text, /выключена/u);
});

test("бот проверяет точные ответы и допустимые варианты", () => {
  assert.equal(isCorrectAnswer(1, "23:30:55"), true);
  assert.equal(isCorrectAnswer(1, "23:31"), true);
  assert.equal(isCorrectAnswer(2, "23:37"), true);
  assert.equal(isCorrectAnswer(3, "пирс B-2"), true);
  assert.equal(isCorrectAnswer(3, "C-3"), false);
});

test("дело 08 требует строгий чч:мм и различает ловушки", () => {
  assert.equal(isCorrectAnswer(8, "23:46"), true);
  assert.equal(isCorrectAnswer(8, "в 23:46"), true);
  assert.equal(evaluateAnswer(8, "23:42").status, "trap");
  assert.match(evaluateAnswer(8, "23:42").message, /время на кадре/u);
  assert.equal(evaluateAnswer(8, "23:38").status, "trap");
  assert.match(evaluateAnswer(8, "23:38").message, /вычесть/u);
  for (const malformed of ["2346", "23.46", "23:46:00", "25:00", "23:75", "полночь"]) {
    assert.equal(evaluateAnswer(8, malformed).status, "invalid", malformed);
  }
});

test("ошибка формата в деле 08 не засчитывается как попытка", async () => {
  const store = createMemoryProgressStore();
  const issued = await handleUpdate(message("/case 8"), { previewMode: true, progressStore: store });
  const caseAction = issued.find((a) => a.type === "message");
  const [invalid] = await handleUpdate(
    message("2346", { reply_to_message: { text: caseAction.text } }),
    { progressStore: store },
  );
  assert.match(invalid.text, /строгий формат чч:мм/u);
  assert.equal(store.snapshot("1001", 8).attempts_count, 0);

  const [trap] = await handleUpdate(
    message("23:42", { reply_to_message: { text: caseAction.text } }),
    { progressStore: store },
  );
  assert.match(trap.text, /время на кадре/u);
  assert.equal(store.snapshot("1001", 8).attempts_count, 1);

  const [right] = await handleUpdate(
    message("23:46", { reply_to_message: { text: caseAction.text } }),
    { progressStore: store },
  );
  assert.match(right.text, /Кадр снят в 23:46/u);
  assert.equal(store.snapshot("1001", 8).status, "completed");
});

test("дело 10 принимает дату и время и объясняет ловушку 11:49", () => {
  assert.equal(isCorrectAnswer(10, "20 декабря, 11:48:12"), true);
  assert.equal(isCorrectAnswer(10, "11:48"), true);
  assert.equal(isCorrectAnswer(10, "20 декабря в 11:48"), true);
  assert.equal(evaluateAnswer(10, "11:49").status, "trap");
  assert.match(evaluateAnswer(10, "11:49").message, /время подачи заявления/u);
  assert.equal(evaluateAnswer(10, "завтра").status, "invalid");
});

test("верный ответ завершает дело (включая ответ обычным сообщением без reply) и сохраняет попытку", async () => {
  const store = createMemoryProgressStore();
  await handleUpdate(message("/case 1"), { previewMode: true, progressStore: store });
  const [reply] = await handleUpdate(
    message("23:30:55"),
    { progressStore: store },
  );
  assert.match(reply.text, /Верно: запись началась в 23:30:55/u);
  assert.equal(store.snapshot("1001", 1).status, "completed");
  assert.equal(store.snapshot("1001", 1).attempts_count, 1);
});

test("ошибочный ответ сохраняет попытку и не блокирует верную", async () => {
  const store = createMemoryProgressStore();
  const issued = await handleUpdate(message("/case 2"), { previewMode: true, progressStore: store });
  const caseAction = issued.find((a) => a.type === "message");
  const wrong = await handleUpdate(
    message("23:44", { reply_to_message: { text: caseAction.text } }),
    { progressStore: store },
  );
  const right = await handleUpdate(
    message("23:37", { reply_to_message: { text: caseAction.text } }),
    { progressStore: store },
  );
  assert.match(wrong[0].text, /терминале/u);
  assert.match(right[0].text, /Верно: заказ сделан в 23:37/u);
  assert.equal(store.snapshot("1001", 2).attempts_count, 2);
  assert.equal(store.snapshot("1001", 2).status, "completed");
});

test("подсказки из callback и команды учитываются, /progress показывает состояние", async () => {
  const store = createMemoryProgressStore();
  const caseAction = await handleUpdate(message("/case 1"), { previewMode: true, progressStore: store });
  const callback = await handleUpdate({
    callback_query: {
      id: "cb-1",
      from: { id: 1001 },
      data: "hint:1:1",
      message: { chat: { id: 42 }, message_id: 10 },
    },
  }, { progressStore: store });
  assert.equal(callback[0].type, "callbackAck");
  assert.match(callback[1].text, /Подсказка 1 из 3/u);
  assert.equal(callback[1].replyMarkup.inline_keyboard[0][0].callback_data, "hint:1:2");

  await handleUpdate(message("/hint 1 3"), { progressStore: store });
  const [progress] = await handleUpdate(message("/progress"), { progressStore: store });
  assert.match(progress.text, /Решено: 0 из 12/u);
  assert.match(progress.text, /Пять минут тишины — в работе; попыток: 0; подсказок: 3/u);
  assert.equal(store.snapshot("1001", 1).hints_used, 3);
  assert.match(caseAction.find((a) => a.type === "message").text, /ДЕЛО № 01/u);
});

test("все 12 дел выдаются в тестовом режиме и сохраняют прогресс", async () => {
  for (const item of CASES) {
    const store = createMemoryProgressStore();
    const actions = await handleUpdate(message(`/case ${item.id}`), { previewMode: true, progressStore: store });
    const msg = actions.find((a) => a.type === "message");
    const photo = actions.find((a) => a.type === "photo");
    assert.match(msg.text, new RegExp(`ДЕЛО № ${String(item.id).padStart(2, "0")}`, "u"));
    assert.equal(photo?.type, "photo");
    assert.match(photo.filePath, new RegExp(`case-${String(item.id).padStart(2, "0")}-evidence\\.png$`, "u"));
    assert.equal(store.snapshot("1001", item.id).status, "in_progress");
  }
});

test("/today сразу открывает демо-дело №01 в любую дату, даже до 20 декабря", async () => {
  const actions = await handleUpdate(message("/today"), {
    now: new Date("2026-12-03T12:00:00Z"),
    timeZone: "UTC",
    progressStore: createMemoryProgressStore(),
  });
  const reply = actions.find((a) => a.type === "message");
  const photo = actions.find((a) => a.type === "photo");
  assert.match(reply.text, /ДЕЛО № 01/u);
  assert.equal(photo, undefined);
});

test("раскрытие финала дела №12 присылает голосовое сообщение Лины", async () => {
  const store = createMemoryProgressStore();
  await handleUpdate(message("/case 12"), { previewMode: true, progressStore: store });
  const res = await handleUpdate(message("Марк Рэй"), { progressStore: store });
  assert.equal(res.length, 2);
  assert.match(res[0].text, /Марк Рэй/u);
  assert.equal(res[1].type, "voice");
  assert.match(res[1].filePath, /case-12-lina-voice\.ogg$/u);
});

test("/progress не раскрывает личную сводку в групповом чате", async () => {
  const [reply] = await handleUpdate(message("/progress", {
    chat: { id: -100123, type: "supergroup" },
  }), {
    progressStore: {
      async getProgress() {
        throw new Error("Group chats must not read private progress.");
      },
    },
  });
  assert.match(reply.text, /только в личном чате/u);
});

test("повторная выдача завершённого дела не сбрасывает его статус", async () => {
  const store = createMemoryProgressStore();
  const issued = await handleUpdate(message("/case 1"), { previewMode: true, progressStore: store });
  const caseAction = issued.find((a) => a.type === "message");
  await handleUpdate(message("23:30:55", { reply_to_message: { text: caseAction.text } }), { progressStore: store });
  await handleUpdate(message("/case 1"), { previewMode: true, progressStore: store });
  assert.equal(store.snapshot("1001", 1).status, "completed");
});

test("без reply на сообщение бота нельзя перепутать номер дела", async () => {
  const [reply] = await run(message("23:30:55"));
  assert.match(reply.text, /ответь на сообщение с загадкой/u);
});

test("PostgreSQL adapter использует параметризованные запросы и Telegram ID как строку", async () => {
  const calls = [];
  const pool = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      return { rows: [] };
    },
    async end() {},
  };
  const store = createPostgresProgressStore({ pool });
  await store.recordAttempt(9_876_543_210, 3, true);
  await store.recordHint("9876543210", 3, 2);
  await store.getProgress("9876543210");

  assert.equal(calls[0].values[0], "9876543210");
  assert.deepEqual(calls[1].values, ["9876543210", 3, true]);
  assert.deepEqual(calls[3].values, ["9876543210", 3, 2]);
  assert.deepEqual(calls[4].values, ["9876543210"]);
  assert.match(calls[1].sql, /ON CONFLICT \(telegram_user_id, case_id\)/u);
  assert.match(calls[1].sql, /attempts_count = bot_case_progress\.attempts_count \+ 1/u);
  assert.equal(calls.some(({ sql }) => sql.includes("9876543210")), false);
  await store.close();
});

test("PostgreSQL adapter rejects invalid Telegram IDs before SQL", async () => {
  const calls = [];
  const store = createPostgresProgressStore({
    pool: {
      async query(sql, values) {
        calls.push({ sql, values });
        return { rows: [] };
      },
    },
  });
  for (const invalidId of ["0", "000", "-1", "9223372036854775808"]) {
    await assert.rejects(() => store.getProgress(invalidId), /positive integer/u);
  }
  assert.equal(calls.length, 0);
  await store.close();
});

function createReceiptPool() {
  const receipts = new Map();
  let snapshot = null;
  const cloneReceipts = () => new Map(
    [...receipts.entries()].map(([key, value]) => [key, structuredClone(value)]),
  );

  async function query(sql, values = []) {
    const statement = sql.replace(/\s+/gu, " ").trim();
    if (statement === "BEGIN") {
      snapshot = cloneReceipts();
      return { rows: [] };
    }
    if (statement === "COMMIT") {
      snapshot = null;
      return { rows: [] };
    }
    if (statement === "ROLLBACK") {
      if (snapshot) {
        receipts.clear();
        for (const [key, value] of snapshot) receipts.set(key, value);
      }
      snapshot = null;
      return { rows: [] };
    }
    if (statement.startsWith("INSERT INTO public.bot_update_receipts")) {
      const id = String(values[0]);
      if (receipts.has(id)) return { rows: [] };
      receipts.set(id, { actions: [], delivered_at: null });
      return { rows: [{ update_id: id }] };
    }
    if (statement.startsWith("SELECT actions, delivered_at FROM public.bot_update_receipts")) {
      const receipt = receipts.get(String(values[0]));
      return { rows: receipt ? [structuredClone(receipt)] : [] };
    }
    if (statement.startsWith("UPDATE public.bot_update_receipts SET actions = $2::jsonb")) {
      const receipt = receipts.get(String(values[0]));
      if (receipt) receipt.actions = JSON.parse(values[1]);
      return { rows: [], rowCount: receipt ? 1 : 0 };
    }
    if (statement.startsWith("UPDATE public.bot_update_receipts SET delivered_at")) {
      const receipt = receipts.get(String(values[0]));
      if (receipt) {
        receipt.delivered_at ??= new Date().toISOString();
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
  };
}

test("PostgreSQL adapter дедуплицирует update_id и повторяет недоставленные actions", async () => {
  const store = createPostgresProgressStore({ pool: createReceiptPool() });
  let handlerCalls = 0;
  const first = await store.processUpdate(17, async () => {
    handlerCalls += 1;
    return [
      { type: "message", text: "ответ" },
      { type: "callbackAck", callbackQueryId: "old-callback" },
    ];
  });
  const retry = await store.processUpdate("17", async () => {
    handlerCalls += 1;
    return [];
  });

  assert.equal(first.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.actions, [{ type: "message", text: "ответ" }]);
  await store.markUpdateDelivered(17);
  const deliveredRetry = await store.processUpdate(17, async () => {
    handlerCalls += 1;
    return [];
  });
  assert.deepEqual(deliveredRetry.actions, []);
  assert.equal(handlerCalls, 1);
  await assert.rejects(() => store.processUpdate(-1, async () => []), /non-negative integer/u);
  await store.close();
});

test("PostgreSQL adapter rolls back a failed update so Telegram can retry it", async () => {
  const store = createPostgresProgressStore({ pool: createReceiptPool() });
  await assert.rejects(
    () => store.processUpdate(18, async () => { throw new Error("temporary failure"); }),
    /temporary failure/u,
  );
  const retry = await store.processUpdate(18, async () => [{ type: "message", text: "повтор" }]);
  assert.equal(retry.duplicate, false);
  assert.deepEqual(retry.actions, [{ type: "message", text: "повтор" }]);
  await store.close();
});

test("PostgreSQL adapter требует DATABASE_URL, если пул не передан явно", () => {
  assert.throws(
    () => createPostgresProgressStore({ connectionString: "", pool: null }),
    /DATABASE_URL/u,
  );
});

test("ошибки формата в делах 05, 08 и 10 не спойлерят правильные ответы", () => {
  const err05 = evaluateAnswer(5, "не знаю");
  assert.equal(err05.status, "invalid");
  assert.doesNotMatch(err05.message, /4\s?000/u);

  const err08 = evaluateAnswer(8, "2346");
  assert.equal(err08.status, "invalid");
  assert.doesNotMatch(err08.message, /23:46/u);

  const err10 = evaluateAnswer(10, "завтра");
  assert.equal(err10.status, "invalid");
  assert.doesNotMatch(err10.message, /11:48/u);
});

test("дело 05 принимает суммы в тысячах, но отклоняет просто 4", () => {
  assert.equal(isCorrectAnswer(5, "4000"), true);
  assert.equal(isCorrectAnswer(5, "$4 000"), true);
  assert.equal(isCorrectAnswer(5, "4 тысячи"), true);
  assert.equal(isCorrectAnswer(5, "4 тыс."), true);
  assert.equal(isCorrectAnswer(5, "4к"), true);
  assert.equal(isCorrectAnswer(5, "4"), false);
  assert.equal(isCorrectAnswer(5, "$4"), false);
});

test("дело 12 принимает имя виновного вместе с перечислением улик и отклоняет чужих подозреваемых", () => {
  assert.equal(isCorrectAnswer(12, "Марк Рэй"), true);
  assert.equal(isCorrectAnswer(12, "Марк Рэй, пропуск 17 и пресс-релиз"), true);
  assert.equal(isCorrectAnswer(12, "Это Марк Рэй — принтер и договор"), true);
  assert.equal(isCorrectAnswer(12, "Айрис Белл"), false);
  assert.equal(isCorrectAnswer(12, "Дэмиен Кросс, потому что он работал с Марком"), false);
});

test("нельзя обойти календарь через /hint, hint-callback или поддельный reply на закрытое дело", async () => {
  const store = createMemoryProgressStore();
  const [hintCmd] = await handleUpdate(message("/hint 12 3"), { progressStore: store });
  assert.match(hintCmd.text, /ещё не открыто/u);
  assert.equal(store.snapshot("1001", 12), null);

  const hintCb = await handleUpdate({
    callback_query: {
      id: "cb-locked",
      from: { id: 1001 },
      data: "hint:12:3",
      message: { chat: { id: 42, type: "private" }, message_id: 11 },
    },
  }, { progressStore: store });
  assert.equal(hintCb.length, 1);
  assert.match(hintCb[0].text, /ещё не открыто/u);
  assert.equal(store.snapshot("1001", 12), null);

  const [spoofedReply] = await handleUpdate(
    message("Марк Рэй", {
      reply_to_message: { text: "ДЕЛО № 12", from: { id: 1001, is_bot: false } },
    }),
    { progressStore: store },
  );
  assert.match(spoofedReply.text, /сообщение бота/u);
  assert.equal(store.snapshot("1001", 12), null);

  const [unissuedReply] = await handleUpdate(
    message("Марк Рэй", {
      reply_to_message: { text: "ДЕЛО № 12", from: { id: 999, is_bot: true } },
    }),
    { progressStore: store },
  );
  assert.match(unissuedReply.text, /ещё не открыто/u);
  assert.equal(store.snapshot("1001", 12), null);
});

test("/today открывает дела по личному графику от старта игрока и позволяет догонять пропущенные", async () => {
  const store = createMemoryProgressStore();
  const day1 = new Date("2026-12-03T12:00:00Z");
  const day3 = new Date("2026-12-05T12:00:00Z");
  const day15 = new Date("2026-12-18T12:00:00Z");

  assert.equal(getPersonalUnlockedCaseId(day1, day1, "UTC"), 1);
  assert.equal(getPersonalUnlockedCaseId(day1, day3, "UTC"), 3);
  assert.equal(getPersonalUnlockedCaseId(day1, day15, "UTC"), 12);

  const first = await handleUpdate(message("/today"), { now: day1, timeZone: "UTC", progressStore: store });
  const firstMsg = first.find((a) => a.type === "message");
  assert.match(firstMsg.text, /ДЕЛО № 01/u);
  // Pin started_at to day1 so elapsed calendar days are deterministic.
  const firstRow = await store.markCaseIssued("1001", 1);
  firstRow.started_at = day1.toISOString();
  await handleUpdate(message("23:30:55", { reply_to_message: { text: firstMsg.text } }), { progressStore: store });

  const waitDay1 = await handleUpdate(message("/today"), { now: day1, timeZone: "UTC", progressStore: store });
  assert.match(waitDay1[0].text, /уже решены.*откроется завтра/u);

  const second = await handleUpdate(message("/today"), { now: day3, timeZone: "UTC", progressStore: store });
  const secondMsg = second.find((a) => a.type === "message");
  assert.match(secondMsg.text, /ДЕЛО № 02/u);
  await handleUpdate(message("23:37", { reply_to_message: { text: secondMsg.text } }), { progressStore: store });

  const third = await handleUpdate(message("/today"), { now: day3, timeZone: "UTC", progressStore: store });
  const thirdMsg = third.find((a) => a.type === "message");
  assert.match(thirdMsg.text, /ДЕЛО № 03/u);
  await handleUpdate(message("B-2", { reply_to_message: { text: thirdMsg.text } }), { progressStore: store });

  const waitDay3 = await handleUpdate(message("/today"), { now: day3, timeZone: "UTC", progressStore: store });
  assert.match(waitDay3[0].text, /уже решены.*откроется завтра/u);

  const fourth = await handleUpdate(message("/today"), { now: day15, timeZone: "UTC", progressStore: store });
  const fourthMsg = fourth.find((a) => a.type === "message");
  assert.match(fourthMsg.text, /ДЕЛО № 04/u);
});
