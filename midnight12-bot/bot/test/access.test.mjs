import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDeepLink,
  generateAccessToken,
  hashAccessToken,
  normalizeAccessToken,
} from "../access.mjs";
import { handleUpdate } from "../engine.mjs";
import { createPostgresProgressStore } from "../progress-store.mjs";
import { buildCodeBatch, formatCsv, parseArgs } from "../scripts/generate-access-codes.mjs";
import { buildWebhookUrl, parseWebhookArgs } from "../scripts/set-webhook.mjs";

function createMemoryAccessStore(initialTokens = []) {
  const rows = new Map();
  const passes = new Map();
  for (const token of initialTokens) {
    const hash = hashAccessToken(token.code ?? token);
    passes.set(hash, {
      tier: token.tier ?? "standard",
      status: token.status ?? "issued",
      redeemedBy: token.redeemedBy ?? null,
    });
  }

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
    async hasActiveAccess(playerId) {
      return [...passes.values()].some((pass) => pass.status === "active" && pass.redeemedBy === String(playerId));
    },
    async redeemAccessToken(playerId, rawToken) {
      const normalized = normalizeAccessToken(rawToken);
      if (!normalized) return { status: "invalid" };
      const pass = passes.get(hashAccessToken(normalized));
      if (!pass) return { status: "not_found" };
      if (pass.status === "issued") {
        pass.status = "active";
        pass.redeemedBy = String(playerId);
        return { status: "activated", tier: pass.tier, expiresAt: null };
      }
      if (pass.status === "active" && pass.redeemedBy === String(playerId)) {
        return { status: "already_active_by_you", tier: pass.tier, expiresAt: null };
      }
      if (pass.status === "active") return { status: "already_used" };
      if (pass.status === "revoked") return { status: "revoked" };
      return { status: "not_ready" };
    },
  };
}

function msg(text, { userId = 1001, chatType = "private", replyTo } = {}) {
  return {
    message: {
      chat: { id: chatType === "private" ? userId : -1001, type: chatType },
      from: { id: userId },
      text,
      ...(replyTo ? { reply_to_message: { text: replyTo } } : {}),
    },
  };
}

test("генерация, нормализация и SHA-256 хэширование токенов доступа", () => {
  const token = generateAccessToken();
  assert.match(token, /^p_[A-Za-z0-9_-]{24}$/u);
  assert.equal(normalizeAccessToken(`  ${token}  `), token);

  const link = buildDeepLink("@midnight12_bot", token);
  assert.equal(link, `https://t.me/midnight12_bot?start=${token}`);
  assert.equal(normalizeAccessToken(link), token);
  assert.equal(normalizeAccessToken("short"), null);
  assert.equal(normalizeAccessToken("p_too_short"), null);

  const hash = hashAccessToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/u);
  assert.equal(hash, hashAccessToken(link));
});

test("дело №01 остаётся бесплатным демо, а дело №02 требует активации кода при requireAccess=true", async () => {
  const token = generateAccessToken();
  const store = createMemoryAccessStore([token]);
  const dec21 = new Date("2026-12-21T12:00:00Z");
  const opts = {
    now: dec21,
    timeZone: "UTC",
    requireAccess: true,
    paymentUrl: "https://example.com/pay",
    progressStore: store,
  };

  const first = await handleUpdate(msg("/today"), opts);
  const firstMsg = first.find((a) => a.type === "message");
  assert.match(firstMsg.text, /ДЕЛО № 01/u);
  const solved = await handleUpdate(msg("23:30:55", { replyTo: firstMsg.text }), opts);
  assert.deepEqual(solved.map(a => a.type), ["message", "photo", "message"]);
  assert.match(solved[0].text, /1 из 12/u);
  assert.match(solved[1].caption, /Часы спешат/u);
  assert.equal(solved[1].filePath, "public/evidence/receipt-teaser.png");
  assert.match(solved[2].text, /990 ₽.*90 ₽ за дело/u);
  assert.match(solved[2].text, /1 490 ₽/u);
  const buttons = solved[2].replyMarkup.inline_keyboard.flat();
  assert.deepEqual(buttons.slice(0, 2).map(b => b.url), [opts.paymentUrl, opts.paymentUrl]);
  assert.deepEqual(buttons.slice(2).map(b => b.callback_data), ["gift_help", "optin_reminders", "activate_help"]);
  const [, gift] = await handleUpdate({callback_query: {
    id: "gift", from: {id: 1001}, message: msg("").message, data: buttons[2].callback_data,
  }}, opts);
  assert.match(gift.text, /Не активируй/u);
  assert.equal(gift.replyMarkup.inline_keyboard[0][0].url, opts.paymentUrl);

  const [paywall] = await handleUpdate(msg("/today"), opts);
  assert.match(paywall.text, /дело №02/u);
  assert.deepEqual(paywall.replyMarkup, solved[2].replyMarkup);

  const activatedActions = await handleUpdate(msg(`/start ${token}`), opts);
  assert.match(activatedActions[0].text, /активирован/u);
  assert.equal(activatedActions[0].replyMarkup.inline_keyboard[0][0].callback_data, "ar:l:all:0");
  // Дело №02 открывается сразу после активации без ручного ввода /today
  const autoCase02 = activatedActions.slice(1).find((a) => a.type === "message");
  assert.match(autoCase02.text, /ДЕЛО № 02/u);

  const second = await handleUpdate(msg("/today"), opts);
  const secondMsg = second.find((a) => a.type === "message");
  assert.match(secondMsg.text, /ДЕЛО № 02/u);
});

test("активация идемпотентна для владельца, блокирует чужой аккаунт, отозванный код и групповой чат", async () => {
  const validToken = generateAccessToken();
  const revokedToken = generateAccessToken();
  const store = createMemoryAccessStore([
    { code: validToken, status: "issued" },
    { code: revokedToken, status: "revoked" },
  ]);

  const [groupBlocked] = await handleUpdate(
    msg(`/activate ${validToken}`, { userId: 1001, chatType: "supergroup" }),
    { progressStore: store },
  );
  assert.match(groupBlocked.text, /только в личном чате/u);

  const [firstActivate] = await handleUpdate(
    msg(`/activate https://t.me/midnight12_bot?start=${validToken}`, { userId: 1001 }),
    { progressStore: store },
  );
  assert.match(firstActivate.text, /активирован!/u);

  const [repeatSameUser] = await handleUpdate(
    msg(`/start ${validToken}`, { userId: 1001 }),
    { progressStore: store },
  );
  assert.match(repeatSameUser.text, /уже активирован на твоём аккаунте/u);

  const [otherUser] = await handleUpdate(
    msg(`/start ${validToken}`, { userId: 2002 }),
    { progressStore: store },
  );
  assert.match(otherUser.text, /на другом аккаунте/u);

  const [revoked] = await handleUpdate(
    msg(`/activate ${revokedToken}`, { userId: 2002 }),
    { progressStore: store },
  );
  assert.match(revoked.text, /отозван/u);

  const [bad] = await handleUpdate(msg("/activate bad-code", { userId: 2002 }), { progressStore: store });
  assert.match(bad.text, /не найден или указан с ошибкой/u);
});

test("PostgreSQL adapter: redeemAccessToken и hasActiveAccess используют SHA-256 и атомарный UPDATE", async () => {
  const token = generateAccessToken();
  const expectedHash = hashAccessToken(token);
  const calls = [];
  const pool = {
    async query(sql, values = []) {
      const statement = sql.replace(/\s+/gu, " ").trim();
      calls.push({ statement, values });
      if (statement.startsWith("UPDATE public.bot_access_passes")) {
        return { rows: [{ id: 1, tier: "standard", expires_at: null }] };
      }
      if (statement.startsWith("SELECT 1 FROM public.bot_access_passes")) {
        return { rows: [{ "?column?": 1 }] };
      }
      return { rows: [] };
    },
  };
  const store = createPostgresProgressStore({ pool });

  const invalid = await store.redeemAccessToken("1001", "not-a-valid-token");
  assert.equal(invalid.status, "invalid");
  assert.equal(calls.length, 0, "невалидный токен не должен доходить до SQL");

  const redeemed = await store.redeemAccessToken("1001", token);
  assert.equal(redeemed.status, "activated");
  assert.equal(redeemed.tier, "standard");
  const updateCall = calls.find((c) => c.statement.startsWith("UPDATE public.bot_access_passes"));
  assert.ok(updateCall);
  // Offer §7.4: keep NULL for regular passes and preserve explicit test limits.
  assert.doesNotMatch(updateCall.statement, /expires_at\s*=/iu);
  assert.equal(redeemed.expiresAt, null);
  assert.deepEqual(updateCall.values, [expectedHash, "1001"]);
  assert.equal(calls.some((c) => c.statement.includes(token)), false, "сырой токен не должен попадать в SQL");

  const active = await store.hasActiveAccess("1001");
  assert.equal(active, true);
});

test("CLI-генератор кодов формирует валидный CSV и проверяет аргументы", () => {
  const opts = parseArgs(["--count", "3", "--tier", "archive", "--bot", "midnight12_bot", "--dry-run"]);
  assert.equal(opts.count, 3);
  assert.equal(opts.tier, "archive");
  assert.equal(opts.dryRun, true);

  const batch = buildCodeBatch(opts);
  assert.equal(batch.length, 3);
  assert.equal(new Set(batch.map((item) => item.hash)).size, 3);
  const csv = formatCsv(batch);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], "code,link,tier");
  assert.match(lines[1], /^p_[A-Za-z0-9_-]{24},https:\/\/t\.me\/midnight12_bot\?start=p_[A-Za-z0-9_-]{24},archive$/u);

  assert.throws(() => parseArgs(["--count", "0"]), /--count/u);
  assert.throws(() => parseArgs(["--tier", "free"]), /--tier/u);
});

test("утилита set-webhook нормализует HTTPS URL и разбирает флаги", () => {
  assert.equal(buildWebhookUrl("https://bot.example.com"), "https://bot.example.com/telegram/webhook");
  assert.equal(buildWebhookUrl("https://bot.example.com/"), "https://bot.example.com/telegram/webhook");
  assert.equal(
    buildWebhookUrl("https://bot.example.com/telegram/webhook"),
    "https://bot.example.com/telegram/webhook",
  );
  assert.throws(() => buildWebhookUrl("http://bot.example.com"), /https:\/\//u);

  const parsed = parseWebhookArgs(["set", "--", "--url", "https://bot.example.com", "--drop-pending"]);
  assert.equal(parsed.action, "set");
  assert.equal(parsed.url, "https://bot.example.com");
  assert.equal(parsed.dropPending, true);
});

test("уже активированный игрок после первого дела не получает рекламу покупки", async () => {
  const token = generateAccessToken();
  const opts = { requireAccess: true, paymentUrl: "https://example.com/pay", progressStore: createMemoryAccessStore([token]) };
  await handleUpdate(msg(`/start ${token}`), opts);
  const actions = await handleUpdate(msg("23:30:55"), opts);
  assert.equal(actions.length, 1);
  assert.match(actions[0].text, /1 из 12/u);
  assert.equal(actions[0].replyMarkup.inline_keyboard[0][0].callback_data, "today");
});
