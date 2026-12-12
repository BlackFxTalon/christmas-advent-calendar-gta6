import test from "node:test";
import assert from "node:assert/strict";
import { buildDueNotifications, runNotificationTick } from "../notifications.mjs";
import { handleUpdate } from "../engine.mjs";

test("дожим 3ч и 24ч уходит только неоплатившим игрокам с явным согласием marketing_opt_in", () => {
  const doneAt = new Date("2026-12-03T10:00:00Z");
  const baseRowNoOptIn = {
    telegram_user_id: "1001",
    chat_id: "1001",
    case1_completed_at: doneAt.toISOString(),
    max_completed_case_id: 1,
    redeemed_at: null,
    marketing_opt_in: false,
    followup_3h_sent_at: null,
    followup_24h_sent_at: null,
    last_daily_ping_case_id: 0,
    notifications_blocked: false,
  };

  // Without explicit opt-in -> never sends followup pushes (3h or 24h)
  assert.equal(
    buildDueNotifications([baseRowNoOptIn], { now: new Date("2026-12-03T13:30:00Z"), paymentUrl: "https://midnight12case.ru/#buy" }).length,
    0,
  );
  assert.equal(
    buildDueNotifications([baseRowNoOptIn], { now: new Date("2026-12-04T11:00:00Z"), paymentUrl: "https://midnight12case.ru/#buy" }).length,
    0,
  );

  const baseRow = { ...baseRowNoOptIn, marketing_opt_in: true };

  // Before 3h -> nothing
  assert.equal(
    buildDueNotifications([baseRow], { now: new Date("2026-12-03T12:30:00Z"), paymentUrl: "https://midnight12case.ru/#buy" }).length,
    0,
  );

  // At 3.5h -> 3h followup + opt-out button
  const due3h = buildDueNotifications([baseRow], { now: new Date("2026-12-03T13:30:00Z"), paymentUrl: "https://midnight12case.ru/#buy" });
  assert.equal(due3h.length, 1);
  assert.equal(due3h[0].kind, "followup_3h");
  assert.match(due3h[0].action.text, /990 ₽/u);
  assert.equal(due3h[0].action.replyMarkup.inline_keyboard[0][0].url, "https://midnight12case.ru/#buy");
  assert.equal(due3h[0].action.replyMarkup.inline_keyboard[1][0].callback_data, "optout_reminders");

  // At 25h (after 3h sent) -> 24h followup with gift option + opt-out button
  const after3h = { ...baseRow, followup_3h_sent_at: "2026-12-03T13:30:00Z" };
  const due24h = buildDueNotifications([after3h], { now: new Date("2026-12-04T11:00:00Z"), paymentUrl: "https://midnight12case.ru/#buy" });
  assert.equal(due24h.length, 1);
  assert.equal(due24h[0].kind, "followup_24h");
  assert.equal(due24h[0].action.replyMarkup.inline_keyboard.length, 3);
  assert.equal(due24h[0].action.replyMarkup.inline_keyboard[2][0].callback_data, "optout_reminders");
});

test("ежедневный пинг в 20:00 МСК уходит оплатившим при открытии нового дела и не дублируется", () => {
  const paidRow = {
    telegram_user_id: "2002",
    chat_id: "2002",
    case1_completed_at: "2026-12-03T10:00:00Z",
    max_completed_case_id: 2,
    redeemed_at: "2026-12-03T10:05:00Z", // Day 0 -> case 2 unlocked; Day 1 -> case 3 unlocked
    followup_3h_sent_at: null,
    followup_24h_sent_at: null,
    last_daily_ping_case_id: 0,
    notifications_blocked: false,
  };

  // Next day at 19:30 MSK (16:30 UTC) -> too early
  assert.equal(
    buildDueNotifications([paidRow], { now: new Date("2026-12-04T16:30:00Z"), timeZone: "Europe/Moscow" }).length,
    0,
  );

  // Next day at 20:05 MSK (17:05 UTC) -> Case #03 ping!
  const due = buildDueNotifications([paidRow], { now: new Date("2026-12-04T17:05:00Z"), timeZone: "Europe/Moscow" });
  assert.equal(due.length, 1);
  assert.equal(due[0].kind, "daily_ping");
  assert.equal(due[0].caseId, 3);
  assert.match(due[0].action.text, /Дело №03/u);
  assert.equal(due[0].action.replyMarkup.inline_keyboard[0][0].callback_data, "today");

  // Already pinged for Case #03 -> no duplicate
  assert.equal(
    buildDueNotifications([{ ...paidRow, last_daily_ping_case_id: 3 }], { now: new Date("2026-12-04T18:00:00Z"), timeZone: "Europe/Moscow" }).length,
    0,
  );
});

test("runNotificationTick помечает notifications_blocked при 403 Forbidden от Telegram", async () => {
  const marked = { followups: [], pings: [], blocked: [] };
  const store = {
    async listNotificationCandidates() {
      return [
        {
          telegram_user_id: "3003",
          chat_id: "3003",
          case1_completed_at: "2026-12-03T08:00:00Z",
          max_completed_case_id: 1,
          redeemed_at: null,
          marketing_opt_in: true,
          followup_3h_sent_at: null,
          followup_24h_sent_at: null,
          last_daily_ping_case_id: 0,
          notifications_blocked: false,
        },
      ];
    },
    async markFollowupSent(id, kind) { marked.followups.push([id, kind]); },
    async markDailyPingSent(id, cid) { marked.pings.push([id, cid]); },
    async markNotificationsBlocked(id) { marked.blocked.push(id); },
  };

  const res = await runNotificationTick({
    progressStore: store,
    now: new Date("2026-12-03T12:00:00Z"),
    sendAction: async () => { throw new Error("Telegram sendMessage failed (403)"); },
  });
  assert.deepEqual(res, { checked: 1, sent: 0, blocked: 1 });
  assert.deepEqual(marked.blocked, ["3003"]);
  assert.equal(marked.followups.length, 0);
});

test("/start src_reels04 сохраняет UTM-метку и chat_id, а финал Дела №12 содержит кнопки подарка и репоста", async () => {
  const metaCalls = [];
  const rows = new Map();
  const store = {
    async upsertPlayerMeta(playerId, meta) { metaCalls.push({ playerId, ...meta }); },
    async markCaseIssued(playerId, caseId) {
      rows.set(caseId, { case_id: caseId, status: "in_progress", attempts_count: 0, hints_used: 0 });
    },
    async recordAttempt(playerId, caseId, ok) {
      const r = rows.get(caseId) ?? { case_id: caseId, status: "in_progress", attempts_count: 0, hints_used: 0 };
      r.attempts_count += 1;
      if (ok) r.status = "completed";
      rows.set(caseId, r);
    },
    async getProgress() { return [...rows.values()]; },
  };

  const startActions = await handleUpdate(
    { message: { chat: { id: 555, type: "private" }, from: { id: 555 }, text: "/start src_reels04" } },
    { progressStore: store, paymentUrl: "https://midnight12case.ru/#buy" },
  );
  assert.deepEqual(metaCalls[0], { playerId: "555", chatId: 555, utmSource: "src_reels04" });
  assert.ok(startActions.some((a) => a.type === "message" && /ДЕЛО № 01/u.test(a.text)));

  const case12Actions = await handleUpdate(
    { message: { chat: { id: 555, type: "private" }, from: { id: 555 }, text: "/case 12" } },
    { previewMode: true, progressStore: store, paymentUrl: "https://midnight12case.ru/#buy" },
  );
  const case12Text = case12Actions.find((a) => a.type === "message").text;
  const res = await handleUpdate(
    {
      message: {
        chat: { id: 555, type: "private" },
        from: { id: 555 },
        text: "Марк Рэй",
        reply_to_message: { text: case12Text, from: { id: 999, is_bot: true } },
      },
    },
    { progressStore: store, paymentUrl: "https://midnight12case.ru/#buy" },
  );
  assert.equal(res[1].type, "voice");
  assert.equal(res[1].replyMarkup.inline_keyboard.length, 2);
  assert.equal(res[1].replyMarkup.inline_keyboard[0][0].url, "https://midnight12case.ru/#buy");
  assert.match(res[1].replyMarkup.inline_keyboard[1][0].url, /^https:\/\/t\.me\/share\/url/u);
});

test("кнопки optin_reminders, optout_reminders и optout_daily управляют согласием в БД", async () => {
  const optIns = [];
  const blocked = [];
  const store = {
    async setMarketingOptIn(playerId, flag) { optIns.push([playerId, flag]); },
    async markNotificationsBlocked(playerId) { blocked.push(playerId); },
  };

  const optInRes = await handleUpdate(
    { callback_query: { id: "q1", from: { id: 777 }, message: { chat: { id: 777, type: "private" } }, data: "optin_reminders" } },
    { progressStore: store },
  );
  assert.deepEqual(optIns, [["777", true]]);
  assert.equal(optInRes[1].replyMarkup.inline_keyboard[0][0].callback_data, "optout_reminders");

  await handleUpdate(
    { callback_query: { id: "q2", from: { id: 777 }, message: { chat: { id: 777, type: "private" } }, data: "optout_reminders" } },
    { progressStore: store },
  );
  assert.deepEqual(optIns, [["777", true], ["777", false]]);

  await handleUpdate(
    { callback_query: { id: "q3", from: { id: 777 }, message: { chat: { id: 777, type: "private" } }, data: "optout_daily" } },
    { progressStore: store },
  );
  assert.deepEqual(blocked, ["777"]);
});
