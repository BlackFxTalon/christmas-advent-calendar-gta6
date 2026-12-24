// This prologue has its own lifecycle. It never uses the calendar, checkout or notification APIs.
const keyboard = { inline_keyboard: [
  [{ text: "🎵 Повторить мелодию", callback_data: "box:listen" }],
  [{ text: "💡 Подсказка", callback_data: "box:hint" }],
] };
const replay = { inline_keyboard: [[{ text: "↻ Сыграть ещё раз", callback_data: "box:again" }]] };
const prompt = [
  "🎵 Дело №00 · Послание Лины",
  "Перед исчезновением Лина прислала девять нот. В мелодии зашифровано сообщение.",
  "«Считай ноты в каждой группе. Цифры читай справа налево».",
  "Какой код спрятан в мелодии? Пришли три цифры в чат. Можно играть без звука.",
].join("\n\n");

function melody(chatId) {
  return { type: "video", chatId, filePath: "public/evidence/case-00-melody.mp4", caption: prompt, replyMarkup: keyboard };
}

export function codeResult(text) {
  const code = text.replace(/\s/g, "");
  if (!/^\d{3}$/u.test(code)) return "format";
  if (code === "342") return "solved";
  return code === "243" ? "reverse" : "incorrect";
}

export async function handleBox(update, player, isPrivate, store) {
  const query = update.callback_query;
  const message = update.message;
  const chatId = (query?.message ?? message)?.chat?.id;
  const text = message?.text?.trim() ?? "";
  const start = text.match(/^\/start(?:@\w+)?\s+(src_case00|src_vk_case00|src_ig_box00)$/iu);
  const localStart = /^\/case00(?:@\w+)?$/u.test(text);
  const button = query?.data?.startsWith("box:") ? query.data : null;
  const ack = query ? [{ type: "callbackAck", callbackQueryId: query.id }] : [];
  const say = (text, replyMarkup) => [...ack, { type: "message", chatId, text, replyMarkup }];
  const entering = start || localStart;
  if (!isPrivate || !store) {
    if (!entering && !button) return null;
    if (button) return ack;
    return say(isPrivate ? "Дело №00 пока недоступно." : "Дело №00 доступно только в личном чате.");
  }
  if (entering) {
    await store.start(player, start?.[1]?.toLowerCase() ?? "src_case00");
    return [melody(chatId)];
  }
  const help = /^\/help(?:@\w+)?$/iu.test(text);
  const hint = /^\/hint(?:@\w+)?(?:\s+0{1,2})?$/u.test(text);
  if (!button && (query || (text.startsWith("/") && !hint && !help))) {
    if (query?.data === "today" || /^\/(?:start|today|activate|case)(?:@\w+)?(?:\s|$)/iu.test(text)) {
      await store.event(player, "leave");
    }
    return null;
  }
  if (!button && !text) return null;
  const reply = message?.reply_to_message;
  const origin = reply?.text ?? reply?.caption ?? "";
  if (reply && /ДЕЛО\s*№\s*(?:0?[1-9]|1[012])\b/iu.test(origin)) return null;
  const mode = await store.mode(player);
  if (!mode || mode === "away") {
    if (button || /Дело №00/u.test(origin)) return say("Чтобы повторить загадку, отправь /case00.");
    return null;
  }
  if (button === "box:again") {
    await store.event(player, "restart");
    return [...ack, melody(chatId)];
  }
  if (help) return say("Дело №00 · Посчитай ноты в каждой группе и отправь три цифры. Команда /case00 начинает загадку заново.", mode === "opened" ? replay : keyboard);
  if (mode === "opened") return say("Сообщение Лины уже расшифровано. Дело №00 раскрыто.", replay);
  if (button === "box:listen") return [...ack, melody(chatId)];
  if (button === "box:hint" || hint) {
    await store.event(player, "hint");
    return say("🎵 Дело №00 · Подсказка\n\nСчитай значки между разделителями. Начни с правой группы, затем посмотри на среднюю и закончи левой.", keyboard);
  }
  if (button) return ack;
  const result = codeResult(text);
  if (result === "format") return say("Для расшифровки нужны три цифры. Их можно написать слитно или через пробел.", keyboard);
  await store.event(player, result === "solved" ? "solve" : "try");
  if (result === "solved") {
    return [{
      type: "photo", chatId, filePath: "public/evidence/case-00-letter.png",
      caption: "🎵 Дело №00 раскрыто · 342\n\nВ сообщении Лины всего одна строчка.\n\n«Если я исчезну, проверь автоответчик».\n— Лина",
      replyMarkup: replay,
    }];
  }
  return say(result === "reverse"
    ? "Все ноты на месте. Лина просила читать цифры с другого конца. Попробуй ещё раз."
    : "Код не подошёл. Проверь каждую группу отдельно. Попытки не ограничены.", keyboard);
}
