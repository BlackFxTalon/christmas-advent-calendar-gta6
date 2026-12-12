import { getCaseById } from "./cases.mjs";
import { getPersonalUnlockedCaseId } from "./engine.mjs";

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function getLocalHour(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  return hour === 24 ? 0 : hour;
}

function buildPayKeyboard(paymentUrl, includeGift = false) {
  const rows = [];
  if (paymentUrl) {
    rows.push([{ text: "🔓 Открыть все 12 дней — 990 ₽", url: paymentUrl }]);
    if (includeGift) {
      rows.push([{ text: "👥 Для двоих (2 доступа) — 1 490 ₽", url: paymentUrl }]);
    }
  } else {
    rows.push([{ text: "🔓 Открыть все 12 дней — 990 ₽", callback_data: "buy" }]);
  }
  rows.push([{ text: "🔕 Отключить напоминания", callback_data: "optout_reminders" }]);
  return { inline_keyboard: rows };
}

export function buildDueNotifications(candidates, {
  now = new Date(),
  timeZone = "Europe/Moscow",
  paymentUrl = "",
  requireAccess = true,
  dailyPingHour = 20,
} = {}) {
  const nowMs = now.getTime();
  const localHour = getLocalHour(now, timeZone);
  const due = [];

  for (const row of candidates) {
    const playerId = String(row.telegram_user_id);
    const chatId = Number(row.chat_id);
    if (!Number.isFinite(chatId) || row.notifications_blocked) continue;

    const hasAccess = Boolean(row.redeemed_at);
    const case1DoneMs = row.case1_completed_at ? new Date(row.case1_completed_at).getTime() : NaN;
    const maxCompleted = Number(row.max_completed_case_id || 0);
    const lastPinged = Number(row.last_daily_ping_case_id || 0);

    // 1. Follow-up pushes for unpaid users who completed Case #01 AND explicitly opted in
    if (requireAccess && !hasAccess && Boolean(row.marketing_opt_in) && Number.isFinite(case1DoneMs)) {
      const elapsed = nowMs - case1DoneMs;
      if (!row.followup_3h_sent_at && elapsed >= THREE_HOURS_MS && elapsed < TWENTY_FOUR_HOURS_MS) {
        due.push({
          kind: "followup_3h",
          playerId,
          action: {
            type: "message",
            chatId,
            text: [
              "🕵️ В архив поступила новая улика — чек из бара «Сан-Сол» со сбитым временем.",
              "",
              "Алиби Марка уже дало трещину, а Дело №02 откроется сразу после активации доступа (990 ₽ за все 11 оставшихся вечеров).",
            ].join("\n"),
            replyMarkup: buildPayKeyboard(paymentUrl, false),
          },
        });
        continue;
      }
      if (!row.followup_24h_sent_at && elapsed >= TWENTY_FOUR_HOURS_MS) {
        due.push({
          kind: "followup_24h",
          playerId,
          action: {
            type: "message",
            chatId,
            text: [
              "📹 Из архива охраны извлекли запись камеры H-3 в служебном коридоре.",
              "",
              "Ты уже раскрыл Дело №01 — до финала осталось 11 вечеров (~82 ₽ за вечер). Продолжим расследование?",
            ].join("\n"),
            replyMarkup: buildPayKeyboard(paymentUrl, true),
          },
        });
        continue;
      }
    }

    // 2. Daily 20:00 ping for paid players when a new unsolved case is unlocked
    if (hasAccess && localHour >= dailyPingHour) {
      const unlocked = getPersonalUnlockedCaseId(row.redeemed_at, now, timeZone, { bonusCase: true });
      const nextCaseId = maxCompleted + 1;
      if (nextCaseId >= 2 && nextCaseId <= unlocked && nextCaseId <= 12 && nextCaseId > lastPinged) {
        const nextCase = getCaseById(nextCaseId);
        const num = String(nextCaseId).padStart(2, "0");
        const title = nextCase ? ` «${nextCase.title}»` : "";
        due.push({
          kind: "daily_ping",
          playerId,
          caseId: nextCaseId,
          action: {
            type: "message",
            chatId,
            text: `🕵️ В папке открылось Дело №${num}${title}.\n\nНовые улики уже в архиве — нажми кнопку ниже, чтобы продолжить расследование.`,
            replyMarkup: {
              inline_keyboard: [
                [{ text: `▶ Открыть Дело №${num}`, callback_data: "today" }],
                [{ text: "🔕 Отключить ежедневные напоминания", callback_data: "optout_daily" }],
              ],
            },
          },
        });
      }
    }
  }

  return due;
}

export async function runNotificationTick({
  progressStore,
  sendAction,
  now = new Date(),
  timeZone = "Europe/Moscow",
  paymentUrl = "",
  requireAccess = true,
  dailyPingHour = 20,
}) {
  if (typeof progressStore?.listNotificationCandidates !== "function") {
    return { checked: 0, sent: 0, blocked: 0 };
  }
  const candidates = await progressStore.listNotificationCandidates();
  const due = buildDueNotifications(candidates, { now, timeZone, paymentUrl, requireAccess, dailyPingHour });
  let sent = 0;
  let blocked = 0;

  for (const item of due) {
    try {
      await sendAction(item.action);
      if (item.kind === "followup_3h") {
        await progressStore.markFollowupSent(item.playerId, "3h");
      } else if (item.kind === "followup_24h") {
        await progressStore.markFollowupSent(item.playerId, "24h");
      } else if (item.kind === "daily_ping") {
        await progressStore.markDailyPingSent(item.playerId, item.caseId);
      }
      sent += 1;
    } catch (error) {
      if (/\(403\)/u.test(String(error?.message ?? ""))) {
        await progressStore.markNotificationsBlocked?.(item.playerId).catch(() => {});
        blocked += 1;
      } else {
        console.error(`Notification send failed for ${item.kind}: ${error?.message ?? error}`);
      }
    }
  }
  return { checked: candidates.length, sent, blocked };
}
