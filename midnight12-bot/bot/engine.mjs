import { handleBox } from "./case00.mjs";
import { pricesLink, tierLink, report } from "./stats.mjs";
import { CASES, getCaseById } from "./cases.mjs";
import { handleArchiveCommand, handleArchiveCallback } from "./archive.mjs";
import { ACCESS_TOKEN_PREFIX } from "./access.mjs";

const LAUNCH_YEAR = 2026;
const FIRST_DAY = 20;
const LAST_DAY = 31;

const START_KEYBOARD = { inline_keyboard: [[{ text: "❓ Как играть", callback_data: "help" }]] };

const HELP_TEXT = [
  "Команды:",
  "/today — открыть текущее дело расследования",
  "/progress — посмотреть сохранённый прогресс",
  "/archive — архив уже открытых дел и улик",
  "/activate <код> — активировать оплаченный или подарочный доступ",
  "/hint 1 — запросить первую подсказку к делу 1 (или нажать кнопку под делом)",
  "",
  "Чтобы дать ответ, просто напиши его в чат (если открыто одно дело) или ответь на сообщение с загадкой.",
  "Дело №01 доступно сразу бесплатно. После активации доступа Дело №02 открывается сразу, а остальные — по одному каждый день.",
].join("\n");

function getDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]));
}

export function getAvailableCaseId(date = new Date(), timeZone = "Europe/Moscow") {
  const { month, day } = getDateParts(date, timeZone);
  if (month !== 12 || day < FIRST_DAY || day > LAST_DAY) return null;
  const caseId = day - (FIRST_DAY - 1);
  return caseId >= 1 && caseId <= CASES.length ? caseId : null;
}

function getCalendarDayIndex(date, timeZone) {
  const { year, month, day } = getDateParts(date, timeZone);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function getPersonalUnlockedCaseId(startDate, now = new Date(), timeZone = "Europe/Moscow", { bonusCase = false } = {}) {
  const start = startDate instanceof Date ? startDate : new Date(startDate);
  if (Number.isNaN(start.getTime())) return 1;
  const elapsedDays = Math.max(0, getCalendarDayIndex(now, timeZone) - getCalendarDayIndex(start, timeZone));
  return Math.min(CASES.length, elapsedDays + (bonusCase ? 2 : 1));
}

export function getMaxUnlockedCaseId(date = new Date(), timeZone = "Europe/Moscow", launchYear = LAUNCH_YEAR) {
  const { year, month, day } = getDateParts(date, timeZone);
  if (year < launchYear) return 0;
  if (year > launchYear) return CASES.length;
  if (month < 12 || day < FIRST_DAY) return 0;
  return Math.min(CASES.length, day - (FIRST_DAY - 1));
}

export function normalizeAnswer(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("ru-RU")
    .replaceAll("ё", "е")
    .replace(/[^a-zа-я0-9]/giu, "");
}

// Strict clock parser: accepts 23:46, 23:46:00 or "в 23:46".
// With allowSeconds=false only чч:мм is accepted (case 08 requires it).
// Returns seconds since midnight or null when the format does not match.
export function parseClock(text, { allowSeconds = true } = {}) {
  const match = String(text ?? "")
    .normalize("NFKC")
    .trim()
    .match(/^(?:в\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/iu);
  if (!match) return null;
  if (!allowSeconds && match[3] != null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

export function parseMoment(text) {
  const match = String(text ?? "")
    .normalize("NFKC")
    .trim()
    .match(/^(?:(\d{1,2})\s+декабря[,\s]*(?:в\s*)?)?(?:в\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/iu);
  if (!match) return null;
  const day = match[1] ? Number(match[1]) : null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = Number(match[4] ?? 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  if (day != null && (day < 1 || day > 31)) return null;
  return { day, seconds: hours * 3600 + minutes * 60 + seconds };
}

function acceptedClocks(item) {
  return [...new Set((item.answers ?? []).map(parseClock).filter((value) => value != null))];
}

function normalizeMoney(text) {
  const normalized = String(text ?? "").normalize("NFKC").toLocaleLowerCase("ru-RU").trim();
  const thousandsMatch = normalized.match(/^(?:[$€₽]\s*)?(\d+(?:[.,]\d+)?)\s*(?:тысяч[иа]?|тыс\.?|[кk])(?=$|[\s.,!?;:)\-$€₽])/iu);
  if (thousandsMatch) {
    const numeric = Number(thousandsMatch[1].replace(",", "."));
    if (Number.isFinite(numeric)) return String(Math.round(numeric * 1000));
  }
  const digits = normalized.replace(/[^\d]/gu, "");
  return digits === "" ? null : digits.replace(/^0+(?=\d)/u, "");
}

function defaultFormatError(item) {
  if (item.answerType === "clock") return "Нужен строгий формат чч:мм (или чч:мм:сс), например 21:15. Такая попытка не засчитана.";
  if (item.answerType === "moment") return "Укажи время, например 09:15:00 или 09:15.";
  return "Не удалось разобрать ответ. Проверь формат и попробуй снова.";
}

// Returns { status, message, correct } where status is
// correct | incorrect | trap | invalid. Invalid answers are not recorded
// as attempts, so a formatting mistake never worsens player progress.
export function evaluateAnswer(caseId, answer) {
  const item = typeof caseId === "object" && caseId !== null ? caseId : getCaseById(caseId);
  if (!item) return { status: "incorrect", correct: false, message: "Это дело ещё не подключено к боту." };
  const raw = String(answer ?? "").trim();

  if (item.answerType === "clock") {
    const allowSeconds = item.timeFormat !== "HH:MM";
    const parsed = parseClock(raw, { allowSeconds });
    if (parsed == null) {
      return { status: "invalid", correct: false, message: item.formatError ?? defaultFormatError(item) };
    }
    const trap = item.traps
      ? Object.entries(item.traps).find(([key]) => parseClock(key, { allowSeconds }) === parsed)
      : null;
    if (trap) return { status: "trap", correct: false, message: trap[1] };
    if (acceptedClocks(item).includes(parsed)) return { status: "correct", correct: true, message: item.correct };
    return { status: "incorrect", correct: false, message: item.incorrect };
  }

  if (item.answerType === "moment") {
    const parsed = parseMoment(raw);
    if (parsed == null) {
      return { status: "invalid", correct: false, message: item.formatError ?? defaultFormatError(item) };
    }
    const trap = item.traps ? Object.entries(item.traps).find(([key]) => parseMoment(key)?.seconds === parsed.seconds) : null;
    if (trap) return { status: "trap", correct: false, message: trap[1] };
    const accepted = (item.answers ?? []).map(parseMoment).filter(Boolean);
    const allowedDays = new Set(accepted.map((value) => value.day).filter((day) => day != null));
    const dayMatches = parsed.day == null || allowedDays.size === 0 || allowedDays.has(parsed.day);
    if (dayMatches && accepted.some((value) => value.seconds === parsed.seconds)) {
      return { status: "correct", correct: true, message: item.correct };
    }
    return { status: "incorrect", correct: false, message: item.incorrect };
  }

  if (item.answerType === "money") {
    const normalized = normalizeMoney(raw);
    if (normalized == null) {
      return { status: "invalid", correct: false, message: item.formatError ?? "Назови сумму числом, например 2500." };
    }
    if ((item.answers ?? []).some((candidate) => normalizeMoney(candidate) === normalized)) {
      return { status: "correct", correct: true, message: item.correct };
    }
    return { status: "incorrect", correct: false, message: item.incorrect };
  }

  const normalized = normalizeAnswer(raw);
  if (normalized === "") {
    return { status: "invalid", correct: false, message: item.formatError ?? defaultFormatError(item) };
  }
  const matched = (item.answers ?? []).some((candidate) => normalizeAnswer(candidate) === normalized)
    || (item.matchPatterns ?? []).some((pattern) => pattern.test(raw));
  return matched
    ? { status: "correct", correct: true, message: item.correct }
    : { status: "incorrect", correct: false, message: item.incorrect };
}

export function isCorrectAnswer(caseId, answer) {
  return evaluateAnswer(caseId, answer).status === "correct";
}

function getPlayerId(update) {
  const id = update?.message?.from?.id ?? update?.callback_query?.from?.id;
  return id == null ? null : String(id);
}

function parseCaseId(text) {
  const match = String(text ?? "").match(/ДЕЛ[ОУ]\s*№\s*0?(\d{1,2})/iu);
  return match ? Number(match[1]) : null;
}

function replyCase(message) {
  // Captions sent before the first case had numbered media.
  if (/^(?:🕶 Входящее видео · Анонимный информатор|🎙 Запись с автоответчика Лины)/u.test(message?.caption ?? "")) return 1;
  return parseCaseId(message?.text ?? message?.caption);
}

function hintKeyboard(caseId, nextStep) {
  if (nextStep > 3) return undefined;
  return {
    inline_keyboard: [[{
      text: `Подсказка ${nextStep} из 3`,
      callback_data: `hint:${caseId}:${nextStep}`,
    }]],
  };
}

function caseMessage(item) {
  return [
    `ВЕРДЕ-БЕЙ · ДЕЛО № ${String(item.id).padStart(2, "0")} / ${item.title.toLocaleUpperCase("ru-RU")}`,
    "",
    item.prompt,
    "",
    item.materials,
    "",
    item.id === 1
      ? "Во сколько началась запись? Пришли время в чат в формате чч:мм:сс."
      : "Напиши ответ прямо в чат (или ответом на это сообщение).",
  ].join("\n");
}

function evidence(chatId, item) {
  const actions = [];
  if (item.video) {
    actions.push({
      type: "video",
      chatId,
      filePath: item.video,
      caption: item.videoCaption ?? `Вводная к делу №${String(item.id).padStart(2, "0")}`,
    });
  }
  if (item.voice) {
    actions.push({
      type: "voice",
      chatId,
      filePath: item.voice,
      caption: item.voiceCaption ?? `Аудиоулика к делу №${String(item.id).padStart(2, "0")}`,
    });
  }
  if (item.card) {
    actions.push({
      type: "photo",
      chatId,
      filePath: item.card,
      caption: `Улики к делу №${String(item.id).padStart(2, "0")}`,
    });
  }
  return actions;
}

async function issueCase(chatId, playerId, item, progressStore, compact = false) {
  await progressStore.markCaseIssued(playerId, item.id);
  if (compact && item.id === 1) {
    return [{
      type: "message", chatId, event: "question",
      text: [
        "🗂 ДЕЛО № 01 · Пять минут тишины",
        "Певица Лина Вэйл исчезла. Менеджер уверяет, что она ушла из бара до 23:30.",
        "На автоответчике Лины записан весь трек из бара, без пауз. Он длился 5 минут 5 секунд. Последняя нота прозвучала в 23:36:00.",
        "Во сколько началась запись? Пришли время прямо в чат, например 21:15:00.",
        "Первое дело бесплатно. Прогресс сохраняется автоматически.",
      ].join("\n\n"),
      replyMarkup: { inline_keyboard: [
        [{ text: "📁 Улики", callback_data: "evidence:1" }, { text: "💡 Подсказка", callback_data: "hint:1:1" }],
        [{ text: "❓ Как играть", callback_data: "help" }],
      ] },
    }];
  }
  const actions = evidence(chatId, item);
  actions.push({
    type: "message",
    chatId,
    text: caseMessage(item),
    replyMarkup: { inline_keyboard: [[{ text: item.id === 1 ? "💡 Нужна подсказка?" : "Подсказка 1 из 3", callback_data: `hint:${item.id}:1` }]] },
  });
  return actions;
}

function chatMessage(chatId, text, replyMarkup) {
  return [{ type: "message", chatId, text, ...(replyMarkup ? { replyMarkup } : {}) }];
}

function missingPlayerMessage(chatId) {
  return chatMessage(chatId, "Не удалось определить Telegram-пользователя. Открой бота в личном чате и повтори действие.");
}

async function isCaseUnlockedForPlayer(playerId, caseId, progressStore, previewMode) {
  if (previewMode) return true;
  const rows = await progressStore.getProgress(playerId);
  return rows.some((row) => Number(row.case_id) === Number(caseId));
}

async function getPlayerAccess(playerId, progressStore, now) {
  if (typeof progressStore.getActiveAccess === "function") {
    return progressStore.getActiveAccess(playerId);
  }
  if (typeof progressStore.hasActiveAccess === "function" && await progressStore.hasActiveAccess(playerId)) {
    return { redeemedAt: now };
  }
  return null;
}

function paywallMessage(chatId, nextCaseId, paymentUrl) {
  const num = String(nextCaseId).padStart(2, "0");
  const lines = [
    "Куда исчезла Лина? Впереди ещё 11 дел, записи камер и показания свидетелей.",
    "",
    "🔓 990 ₽ за продолжение · 90 ₽ за дело",
    "👥 1 490 ₽ за два отдельных доступа. Сверяйте версии или подарите второй доступ. Экономия 490 ₽.",
    "",
    `После активации дело №${num} откроется сразу. Дальше — по одному делу в день. Оплата разовая.`,
  ];
  const keyboard = [];
  if (paymentUrl) {
    keyboard.push([{ text: "🔓 Продолжить — 990 ₽", url: tierLink(paymentUrl, "standard") }]);
    keyboard.push([{ text: "👥 Для двоих — 1 490 ₽", url: tierLink(paymentUrl, "archive") }]);
    keyboard.push([{ text: "🎁 Как подарить игру", callback_data: "gift_help" }]);
  }
  keyboard.push([{ text: "🔔 До двух напоминаний о деле №02", callback_data: "optin_reminders" }]);
  keyboard.push([{ text: "🔑 У меня уже есть код доступа", callback_data: "activate_help" }]);
  return [{ type: "message", chatId, event: "paywall", text: lines.join("\n"), replyMarkup: { inline_keyboard: keyboard } }];
}

async function resolveNextCaseState(playerId, {
  now,
  timeZone,
  progressStore,
  requireAccess = false,
  previewMode = false,
}) {
  const rows = await progressStore.getProgress(playerId);
  const completedIds = new Set(rows.filter((row) => row.status === "completed").map((row) => Number(row.case_id)));

  // Demo case #01 is always open immediately on any date.
  if (!completedIds.has(1)) {
    return { status: "case", caseId: 1, maxCaseId: 1 };
  }

  let maxCaseId = 1;
  if (requireAccess && !previewMode) {
    const access = await getPlayerAccess(playerId, progressStore, now);
    if (!access) {
      return { status: "paywall", caseId: 2, maxCaseId: 1 };
    }
    // Case #02 unlocks immediately on activation day; cases #03–12 open one per day after that.
    maxCaseId = getPersonalUnlockedCaseId(access.redeemedAt ?? now, now, timeZone, { bonusCase: true });
  } else {
    const earliest = rows
      .map((row) => (row.started_at ? new Date(row.started_at) : null))
      .filter((date) => date && !Number.isNaN(date.getTime()))
      .sort((a, b) => a.getTime() - b.getTime())[0];
    maxCaseId = getPersonalUnlockedCaseId(earliest ?? now, now, timeZone);
  }

  for (let id = 1; id <= maxCaseId; id += 1) {
    if (!completedIds.has(id)) {
      return { status: "case", caseId: id, maxCaseId };
    }
  }
  return {
    status: maxCaseId < CASES.length ? "wait_tomorrow" : "all_completed",
    caseId: null,
    maxCaseId,
  };
}

async function handleActivation(chatId, chatType, playerId, rawToken, context) {
  const { progressStore } = context;
  if (chatType !== "private") {
    return chatMessage(chatId, "Активация кода доступа работает только в личном чате с ботом.");
  }
  if (!playerId) return missingPlayerMessage(chatId);
  if (!rawToken) {
    return chatMessage(chatId, "Укажи код активации, например: /activate p_ваш_код — или перейди по полученной ссылке.");
  }
  if (typeof progressStore.redeemAccessToken !== "function") {
    return chatMessage(chatId, "Проверка кодов доступа сейчас отключена на сервере.");
  }

  const result = await progressStore.redeemAccessToken(playerId, rawToken);
  if (result.status === "activated") {
    return [
      ...chatMessage(
        chatId,
        "Доступ к расследованию «12 дней до полуночи» активирован! Открываю следующее дело:",
        {
          inline_keyboard: [
            [{ text: "🗂 Архив улик", callback_data: "ar:l:all:0" }],
          ],
        },
      ),
      ...await issueToday(chatId, playerId, context),
    ];
  }
  if (result.status === "already_active_by_you") {
    return [
      ...chatMessage(
        chatId,
        "Этот доступ уже активирован на твоём аккаунте. Открываю текущее дело:",
      ),
      ...await issueToday(chatId, playerId, context),
    ];
  }
  if (result.status === "already_used") {
    return chatMessage(
      chatId,
      "Этот код доступа уже активирован на другом аккаунте Telegram. Если это ошибка, напиши в поддержку.",
    );
  }
  if (result.status === "revoked") {
    return chatMessage(
      chatId,
      "Этот код доступа был отозван и больше не действует. Если это ошибка, напиши в поддержку.",
    );
  }
  return chatMessage(
    chatId,
    "Код доступа не найден или указан с ошибкой. Проверь ссылку или скопируй код целиком (он начинается с p_).",
  );
}

async function issueToday(chatId, playerId, context) {
  const { progressStore, paymentUrl = "" } = context;
  const state = await resolveNextCaseState(playerId, context);

  if (state.status === "paywall") {
    return paywallMessage(chatId, state.caseId, paymentUrl);
  }
  if (state.status === "wait_tomorrow") {
    return chatMessage(
      chatId,
      `Все открытые дела до №${String(state.maxCaseId).padStart(2, "0")} уже решены. Следующее дело откроется завтра. Прошлые улики всегда доступны в /archive.`,
    );
  }
  if (state.status === "all_completed") {
    return chatMessage(
      chatId,
      "Все 12 дел расследования уже раскрыты. Пересмотреть улики можно в /archive, а статистику — в /progress.",
    );
  }
  return issueCase(chatId, playerId, getCaseById(state.caseId), progressStore, true);
}

function challengeKeyboard(row) {
  if (row?.status !== "completed") return;
  const text = [
    "🕵️ Первое дело «12 дней до полуночи» раскрыто!",
    `Попыток — ${row.attempts_count}. Подсказок — ${row.hints_used}.`,
    "Сможешь лучше? Первое дело бесплатное. Давай сравним результаты через /progress!",
  ].join("\n");
  const link = "https://t.me/midnight12_case_bot?start=src_friend_case01";
  const url = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
  return { inline_keyboard: [[{ text: "🏆 Вызвать друга", url }]] };
}

function formatProgress(rows) {
  const byCase = new Map(rows.map((row) => [Number(row.case_id), row]));
  const solved = rows.filter((row) => row.status === "completed").length;
  const lines = CASES.map((item) => {
    const row = byCase.get(item.id);
    const number = String(item.id).padStart(2, "0");
    if (!row) return `${number}. ${item.title} — ещё не начато`;
    const status = row.status === "completed" ? "решено" : "в работе";
    return `${number}. ${item.title} — ${status}; попыток: ${row.attempts_count}; подсказок: ${row.hints_used}`;
  });
  return [
    "ТВОЙ ПРОГРЕСС",
    `Решено: ${solved} из ${CASES.length}.`,
    "",
    ...lines,
  ].join("\n");
}

async function handleCallback(update, options) {
  const query = update.callback_query;
  const chatId = query.message?.chat?.id;
  if (chatId == null) return [];
  const ack = { type: "callbackAck", callbackQueryId: query.id };
  const playerId = getPlayerId(update);

  if (query.data === "evidence:1") {
    if (!playerId || !await isCaseUnlockedForPlayer(playerId, 1, options.progressStore, false)) {
      return [{ ...ack, text: "Сначала открой дело через /today" }];
    }
    return [{ ...ack, event: "evidence", chatId }, ...evidence(chatId, getCaseById(1))];
  }
  if (query.data === "today") {
    if (!playerId) return [ack, ...missingPlayerMessage(chatId)];
    return [ack, ...await issueToday(chatId, playerId, options)];
  }
  if (query.data === "help") return [{ ...ack, event: "help", chatId }, ...chatMessage(chatId, HELP_TEXT)];
  if (query.data === "buy") {
    return [ack, ...paywallMessage(chatId, 2, options.paymentUrl)];
  }
  if (query.data === "gift_help") {
    return [ack, ...chatMessage(chatId,
      "Для подарка выбери один доступ за 990 ₽. Если тоже хочешь играть, выбери два за 1 490 ₽. После оплаты перешли получателю его одноразовую ссылку. Не активируй её на своём аккаунте.",
      options.paymentUrl ? { inline_keyboard: [[{ text: "Выбрать тариф", url: options.paymentUrl }]] } : undefined,
    )];
  }
  if (query.data === "activate_help") {
    return [ack, ...chatMessage(
      chatId,
      "Если у тебя есть подарочная ссылка — просто перейди по ней. Если код доступа (начинается с p_) — отправь команду:\n/activate p_твой_код",
    )];
  }
  if (query.data === "optin_reminders") {
    if (!playerId) return [ack, ...missingPlayerMessage(chatId)];
    await options.progressStore.setMarketingOptIn?.(playerId, true);
    return [
      { ...ack, text: "Напоминания включены" },
      ...chatMessage(
        chatId,
        "🔔 Могу прислать до двух напоминаний о продолжении — через 3 и 24 часа после разгадки. Отменить их можно в любой момент.",
        { inline_keyboard: [[{ text: "🔕 Отключить напоминания", callback_data: "optout_reminders" }]] },
      ),
    ];
  }
  if (query.data === "optout_reminders") {
    if (!playerId) return [ack, ...missingPlayerMessage(chatId)];
    await options.progressStore.setMarketingOptIn?.(playerId, false);
    return [
      { ...ack, text: "Напоминания отключены" },
      ...chatMessage(chatId, "🔕 Напоминания о продолжении расследования отключены. Ты всегда можешь вернуться в бот самостоятельно."),
    ];
  }
  if (query.data === "optout_daily") {
    if (!playerId) return [ack, ...missingPlayerMessage(chatId)];
    await options.progressStore.markNotificationsBlocked?.(playerId);
    return [
      { ...ack, text: "Ежедневные напоминания отключены" },
      ...chatMessage(chatId, "🔕 Ежедневные напоминания о новых делах отключены. Открывать новые дела можно в любой момент командой /today."),
    ];
  }
  if (String(query.data ?? "").startsWith("ar:")) {
    return handleArchiveCallback(query, {
      cases: CASES,
      progressStore: options.progressStore,
      evidenceStore: options.progressStore,
    });
  }

  const match = String(query.data ?? "").match(/^hint:(\d+):(\d+)$/u);
  if (!match) return [ack];
  const item = getCaseById(match[1]);
  const step = Number(match[2]);
  if (!item || step < 1 || step > 3) return [ack, ...chatMessage(chatId, "Эта подсказка недоступна.")];
  if (!playerId) return [ack, ...missingPlayerMessage(chatId)];
  if (!await isCaseUnlockedForPlayer(playerId, item.id, options.progressStore, options.previewMode)) {
    return [{ ...ack, text: "Это дело ещё не открыто." }];
  }

  await options.progressStore.recordHint(playerId, item.id, step);
  const text = `Подсказка ${step} из 3 · дело №${String(item.id).padStart(2, "0")}\n\n${item.hints[step - 1]}`;
  const markup = step < 3 ? hintKeyboard(item.id, step + 1) : undefined;
  return [{ ...ack, event: "hint", chatId }, ...chatMessage(chatId, text, markup)];
}

export async function handleUpdate(update, {
  now = new Date(),
  timeZone = "Europe/Moscow",
  previewMode = false,
  requireAccess = false,
  paymentUrl = "",
  boxContinue = process.env.BOT_CASE00_CONTINUE === "1",
  progressStore,
} = {}) {
  if (!progressStore) throw new Error("A progressStore is required.");
  const input = update?.message ?? update?.callback_query?.message;
  const sender = getPlayerId(update);
  const privateSender = sender && input?.chat?.type === "private" && String(input.chat.id) === sender;
  const commandText = update?.message?.text?.trim() ?? "";
  if (/^\/(stats|myid)(?:@\w+)?(?:\s|$)/i.test(commandText)) {
    if (!privateSender) return [];
    if (/^\/myid(?:@\w+)?$/i.test(commandText)) return chatMessage(input.chat.id, "Твой Telegram ID · " + sender);
    if (!/^[1-9]\d+$/.test(sender) || sender !== process.env.BOT_STATS_ADMIN_ID) return [];
    const match = commandText.match(/^\/stats(?:@\w+)?(?:\s+([1-9]\d{0,7}))?$/i);
    if (!match) return chatMessage(input.chat.id, "Используй /stats или /stats 2");
    const rows = await progressStore.salesStats?.();
    if (!rows) return chatMessage(input.chat.id, "Аналитика отключена.");
    const page = Number(match[1] || 1);
    const prologue = page === 1 ? await progressStore.box?.stats?.() : [];
    return chatMessage(input.chat.id, report(rows, page, prologue));
  }
  const box = progressStore.box;
  if (update.callback_query?.data === "box:continue") {
    const ack = { type: "callbackAck", callbackQueryId: update.callback_query.id };
    if (!boxContinue || !privateSender || !box) return [ack];
    const source = await box.continueOnce(sender);
    if (!source) return [{ ...ack, text: "Эта кнопка уже неактивна." }];
    await progressStore.upsertPlayerMeta?.(sender, { chatId: input.chat.id, utmSource: source });
    const url = paymentUrl && progressStore.salesRef
      ? pricesLink(paymentUrl, await progressStore.salesRef(sender)) : paymentUrl;
    return [ack, ...await issueToday(input.chat.id, sender, {
      now, timeZone, previewMode, requireAccess, paymentUrl: url, progressStore,
    })];
  }
  const boxActions = await handleBox(update, sender, privateSender, box);
  if (boxActions) {
    const letter = boxActions.find(action => action.type === "photo");
    if (boxContinue && letter) {
      const state = await resolveNextCaseState(sender, { now, timeZone, previewMode, requireAccess, progressStore });
      const first = state.status === "case" && state.caseId === 1;
      const text = first
        ? "Верде-Бэй. 23:36. Лина исчезла. На автоответчике осталась запись. Слышен саксофон, потом тишина.\n\nЧто в этой записи не сходится с показаниями менеджера? Первое дело бесплатно."
        : state.status === "paywall"
          ? "Первое дело уже раскрыто. Для продолжения понадобится полный доступ."
          : "Твои материалы сохранены. Вернуться к расследованию?";
      const button = first ? "🎧 Открыть запись · дело №01"
        : state.status === "paywall" ? "Посмотреть тарифы" : "Продолжить расследование";
      const keys = letter.replyMarkup.inline_keyboard;
      delete letter.replyMarkup;
      boxActions.push(...chatMessage(input.chat.id, text, {
        inline_keyboard: [[{ text: button, callback_data: "box:continue" }], ...keys],
      }));
    }
    return boxActions;
  }
  if (privateSender && paymentUrl && progressStore.salesRef) {
    paymentUrl = pricesLink(paymentUrl, await progressStore.salesRef(sender));
  }
  const context = { now, timeZone, previewMode, requireAccess, paymentUrl, progressStore };
  if (update?.callback_query) return handleCallback(update, context);

  const message = update?.message;
  if (!message || message.chat?.id == null || typeof message.text !== "string") return [];

  const chatId = message.chat.id;
  const playerId = getPlayerId(update);
  const text = message.text.trim();
  const command = text.match(/^\/(start|help|today|progress|archive|case|hint|activate)(?:@\w+)?(?:\s+(.*))?$/iu);
  const name = command?.[1]?.toLocaleLowerCase("ru-RU");
  const args = (command?.[2] ?? "").trim();

  if (name === "start") {
    if (message.chat.type === "private" && playerId && typeof progressStore.upsertPlayerMeta === "function") {
      const utmSource = args && !args.startsWith(ACCESS_TOKEN_PREFIX) ? args : null;
      await progressStore.upsertPlayerMeta(playerId, { chatId, utmSource });
    }
    if (args.startsWith(ACCESS_TOKEN_PREFIX)) {
      return handleActivation(chatId, message.chat.type, playerId, args, context);
    }
    const welcome = [
      "🗂 12 дней до полуночи",
      "",
      "Верде-Бэй. 23:36. Запись на автоответчике певицы Лины Вэйл обрывается. Сама Лина исчезает.",
      "",
      "Полиция закрыла дело. Анонимный информатор передал тебе материалы. Изучай улики, проверяй показания и отправляй ответы прямо в чат.",
      "",
      "Первое дело бесплатно. Прогресс сохраняется автоматически.",
    ].join("\n");
    const welcomeActions = chatMessage(chatId, welcome, START_KEYBOARD);
    if (message.chat.type === "private" && playerId) {
      const today = await issueToday(chatId, playerId, context);
      return today[0]?.event === "question" ? today : [...welcomeActions, ...today];
    }
    return welcomeActions;
  }
  if (name === "activate") {
    return handleActivation(chatId, message.chat.type, playerId, args, context);
  }
  if (name === "help") return chatMessage(chatId, HELP_TEXT);

  if (name === "progress") {
    if (message.chat.type !== "private") {
      return chatMessage(chatId, "Для приватности прогресс можно посмотреть только в личном чате с ботом.");
    }
    if (!playerId) return missingPlayerMessage(chatId);
    const rows = await progressStore.getProgress(playerId);
    return chatMessage(chatId, formatProgress(rows), challengeKeyboard(rows.find(row => Number(row.case_id) === 1)));
  }

  if (name === "archive") {
    return handleArchiveCommand(message, { cases: CASES, progressStore });
  }

  if (name === "today") {
    if (!playerId) return missingPlayerMessage(chatId);
    if (message.chat.type === "private" && typeof progressStore.upsertPlayerMeta === "function") {
      await progressStore.upsertPlayerMeta(playerId, { chatId });
    }
    return issueToday(chatId, playerId, context);
  }

  if (name === "case") {
    const id = Number(args);
    if (!previewMode) return chatMessage(chatId, "Ручная выдача дел выключена. Используй /today — календарь сам откроет доступное дело.");
    const item = getCaseById(id);
    if (!item) return chatMessage(chatId, `В пакете доступны дела с 1 по ${CASES.length}.`);
    if (!playerId) return missingPlayerMessage(chatId);
    return issueCase(chatId, playerId, item, progressStore);
  }

  if (name === "hint") {
    const replyCaseId = replyCase(message.reply_to_message);
    const parsedArgs = args.match(/^(\d{1,2})(?:\s+(\d))?$/u);
    const id = replyCaseId ?? (parsedArgs ? Number(parsedArgs[1]) : null);
    const step = parsedArgs?.[2] ? Number(parsedArgs[2]) : 1;
    const item = getCaseById(id);
    if (!item || step < 1 || step > 3) return chatMessage(chatId, `Укажи номер дела от 1 до ${CASES.length}: /hint 1, /hint 2 или /hint 3.`);
    if (!playerId) return missingPlayerMessage(chatId);
    if (!await isCaseUnlockedForPlayer(playerId, item.id, progressStore, previewMode)) {
      return chatMessage(chatId, "Это дело ещё не открыто. Сначала получи его командой /today.");
    }
    await progressStore.recordHint(playerId, item.id, step);
    const markup = step < 3 ? hintKeyboard(item.id, step + 1) : undefined;
    return [{ type: "message", event: "hint", chatId, text: `Подсказка ${step} из 3 · дело №${String(item.id).padStart(2, "0")}\n\n${item.hints[step - 1]}`, replyMarkup: markup }];
  }

  let targetCaseId = null;
  if (message.reply_to_message) {
    if (message.reply_to_message?.from?.is_bot === false) {
      return chatMessage(chatId, "Ответь именно на сообщение бота с загадкой, чтобы я засчитал решение.");
    }
    targetCaseId = replyCase(message.reply_to_message);
    if (!targetCaseId) {
      return chatMessage(chatId, "Чтобы я понял, к какому делу относится ответ, ответь на сообщение с загадкой. Команды: /today, /progress, /help.");
    }
  } else {
    if (!playerId) return missingPlayerMessage(chatId);
    const rows = await progressStore.getProgress(playerId);
    const activeRows = rows.filter((row) => row.status === "in_progress");
    if (activeRows.length === 1) {
      targetCaseId = Number(activeRows[0].case_id);
    } else {
      return chatMessage(chatId, "Чтобы я понял, к какому делу относится ответ, ответь на сообщение с загадкой (или нажми /today, чтобы открыть текущее дело).");
    }
  }

  const item = getCaseById(targetCaseId);
  if (!item) return chatMessage(chatId, "Это дело ещё не подключено к боту.");
  if (!playerId) return missingPlayerMessage(chatId);
  if (!await isCaseUnlockedForPlayer(playerId, item.id, progressStore, previewMode)) {
    return chatMessage(chatId, "Это дело ещё не открыто. Сначала получи его командой /today.");
  }

  const result = evaluateAnswer(item, text);
  if (result.status === "invalid") {
    return [{ type: "message", chatId, text: result.message, caseId: item.id, event: "invalid_format" }];
  }
  const progress = await progressStore.recordAttempt(playerId, item.id, result.correct);

  const actions = chatMessage(chatId, result.message);
  actions[0].caseId = item.id;
  actions[0].event = result.correct ? "solved" : "wrong_answer";
  if (result.correct) {
    if (item.id === 1) {
      actions[0].text = `✅ Дело №01 раскрыто\n▰▱▱▱▱▱▱▱▱▱▱▱  1 из 12\n\n${result.message}`;
      if (message.chat.type === "private") actions[0].replyMarkup = challengeKeyboard(progress);
    }
    if (item.completionVoice) {
      const shareText = encodeURIComponent("Я раскрыл дело Верде-Бей в интерактивном детективе «12 дней до полуночи»! Попробуй Дело №01 бесплатно:");
      const shareUrl = `https://t.me/share/url?url=${encodeURIComponent("https://t.me/midnight12_case_bot?start=src_share")}&text=${shareText}`;
      const finaleButtons = [
        [paymentUrl
          ? { text: "🎁 Подарить игру другу — 990 ₽", url: tierLink(paymentUrl, "standard") }
          : { text: "🎁 Подарить игру другу — 990 ₽", callback_data: "buy" }],
        [{ text: "📤 Поделиться результатом", url: shareUrl }],
      ];
      actions.push({
        type: "voice",
        chatId,
        filePath: item.completionVoice,
        caption: item.completionVoiceCaption ?? "Аудиозапись финала",
        replyMarkup: { inline_keyboard: finaleButtons },
      });
    }
    if (item.id === 1 && requireAccess && !previewMode) {
      const access = await getPlayerAccess(playerId, progressStore, now);
      if (!access) {
        actions.push({
          type: "photo",
          chatId,
          filePath: "public/evidence/receipt-teaser.png",
          caption: [
            "🧾 Дело №02 · Часы спешат",
            "В чеке из «Сан-Сола» два напитка. Декаф с мёдом всегда заказывала Лина. Для кого второй кофе?",
            "Бармен помнит только силуэт в тёмном пальто. Чтобы проверить его слова, придётся восстановить время заказа. Часы на кассе сбиты.",
          ].join("\n\n"),
        }, ...paywallMessage(chatId, 2, paymentUrl));
      }
    }
    if (!item.completionVoice) {
      const nextState = await resolveNextCaseState(playerId, context);
      if (nextState.status === "case" && nextState.caseId !== item.id) {
        const nextNum = String(nextState.caseId).padStart(2, "0");
        actions[0].replyMarkup = {
          inline_keyboard: [[{ text: `▶ Открыть дело №${nextNum}`, callback_data: "today" }]],
        };
      }
    }
  }
  return actions;
}

export { CASES, formatProgress };
