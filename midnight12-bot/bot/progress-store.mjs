import { postgresBox } from "./case00-store.mjs";
import { statsSql, validRef } from "./stats.mjs";
import { hashAccessToken, normalizeAccessToken } from "./access.mjs";

const MAX_POSTGRES_BIGINT = 9_223_372_036_854_775_807n;

function normalizePlayerId(value) {
  const playerId = String(value ?? "");
  if (!/^[1-9]\d{0,18}$/u.test(playerId) || BigInt(playerId) > MAX_POSTGRES_BIGINT) {
    throw new TypeError("Telegram user ID must be a positive integer within PostgreSQL BIGINT range.");
  }
  return playerId;
}

function normalizeUpdateId(value) {
  const updateId = typeof value === "number" && Number.isSafeInteger(value)
    ? String(value)
    : String(value ?? "");
  if (!/^(0|[1-9]\d{0,18})$/u.test(updateId) || BigInt(updateId) > MAX_POSTGRES_BIGINT) {
    throw new TypeError("Telegram update_id must be a non-negative integer within PostgreSQL BIGINT range.");
  }
  return updateId;
}

function normalizeCaseId(value) {
  const caseId = Number(value);
  if (!Number.isInteger(caseId) || caseId < 1 || caseId > 12) {
    throw new RangeError("Case ID must be an integer between 1 and 12.");
  }
  return caseId;
}

const RETURNING_PROGRESS = `
  RETURNING case_id, status, attempts_count, hints_used, started_at, completed_at
`;

export function createPostgresProgressStore({
  connectionString = process.env.DATABASE_URL,
  pool: suppliedPool,
  inTransaction = false,
  case00 = process.env.BOT_CASE00 === "1",
  analytics = process.env.BOT_SALES_STATS === "1",
} = {}) {
  if (!suppliedPool && !connectionString) {
    throw new Error("Set DATABASE_URL in the server environment.");
  }

  let pool = suppliedPool ?? null;
  let poolPromise = null;

  async function queryOptionalTable(db, sql, values, onMissingTable) {
    if (!inTransaction) {
      try {
        return await db.query(sql, values);
      } catch (error) {
        if (error?.code === "42P01" || error?.code === "42703") return onMissingTable();
        throw error;
      }
    }
    const savepoint = "bot_evidence_views_sp";
    await db.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await db.query(sql, values);
      await db.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
      await db.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {});
      if (error?.code === "42P01" || error?.code === "42703") return onMissingTable();
      throw error;
    }
  }

  async function getPool() {
    if (pool) return pool;
    poolPromise ??= import("pg").then(({ default: pg }) => {
      pool = new pg.Pool({
        connectionString,
        max: 5,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      });
      return pool;
    });
    return poolPromise;
  }

  async function ensurePlayer(playerId) {
    const id = normalizePlayerId(playerId);
    const db = await getPool();
    await db.query(
      `INSERT INTO bot_players (telegram_user_id)
       VALUES ($1)
       ON CONFLICT (telegram_user_id)
       DO UPDATE SET updated_at = NOW()`,
      [id],
    );
    return id;
  }

  return {
    box: case00 ? postgresBox(getPool) : undefined,
    async markCaseIssued(playerId, caseId) {
      const id = await ensurePlayer(playerId);
      const normalizedCaseId = normalizeCaseId(caseId);
      const db = await getPool();
      const result = await db.query(
        `INSERT INTO bot_case_progress
           (telegram_user_id, case_id, status, attempts_count, hints_used, started_at, updated_at)
         VALUES ($1, $2, 'in_progress', 0, 0, NOW(), NOW())
         ON CONFLICT (telegram_user_id, case_id)
         DO UPDATE SET
           status = CASE
             WHEN bot_case_progress.status = 'completed' THEN 'completed'
             ELSE 'in_progress'
           END,
           started_at = COALESCE(bot_case_progress.started_at, NOW()),
           updated_at = NOW()
         ${RETURNING_PROGRESS}`,
        [id, normalizedCaseId],
      );
      return result.rows[0] ?? null;
    },

    async recordHint(playerId, caseId, step) {
      const id = await ensurePlayer(playerId);
      const normalizedCaseId = normalizeCaseId(caseId);
      const hintStep = Number(step);
      if (!Number.isInteger(hintStep) || hintStep < 1 || hintStep > 3) {
        throw new RangeError("Hint step must be an integer between 1 and 3.");
      }
      const db = await getPool();
      const result = await db.query(
        `INSERT INTO bot_case_progress
           (telegram_user_id, case_id, status, attempts_count, hints_used, started_at, updated_at)
         VALUES ($1, $2, 'in_progress', 0, $3, NOW(), NOW())
         ON CONFLICT (telegram_user_id, case_id)
         DO UPDATE SET
           status = CASE
             WHEN bot_case_progress.status = 'completed' THEN 'completed'
             ELSE 'in_progress'
           END,
           hints_used = GREATEST(bot_case_progress.hints_used, EXCLUDED.hints_used),
           started_at = COALESCE(bot_case_progress.started_at, NOW()),
           updated_at = NOW()
         ${RETURNING_PROGRESS}`,
        [id, normalizedCaseId, hintStep],
      );
      return result.rows[0] ?? null;
    },

    async recordAttempt(playerId, caseId, isCorrect) {
      const id = await ensurePlayer(playerId);
      const normalizedCaseId = normalizeCaseId(caseId);
      const correct = Boolean(isCorrect);
      const db = await getPool();
      const result = await db.query(
        `INSERT INTO bot_case_progress
           (telegram_user_id, case_id, status, attempts_count, hints_used, started_at, completed_at, updated_at)
         VALUES (
           $1, $2,
           CASE WHEN $3 THEN 'completed' ELSE 'in_progress' END,
           1, 0, NOW(), CASE WHEN $3 THEN NOW() ELSE NULL END, NOW()
         )
         ON CONFLICT (telegram_user_id, case_id)
         DO UPDATE SET
           attempts_count = bot_case_progress.attempts_count + 1,
           status = CASE
             WHEN bot_case_progress.status = 'completed' OR EXCLUDED.status = 'completed' THEN 'completed'
             ELSE 'in_progress'
           END,
           completed_at = CASE
             WHEN EXCLUDED.status = 'completed' THEN COALESCE(bot_case_progress.completed_at, NOW())
             ELSE bot_case_progress.completed_at
           END,
           started_at = COALESCE(bot_case_progress.started_at, NOW()),
           updated_at = NOW()
         ${RETURNING_PROGRESS}`,
        [id, normalizedCaseId, correct],
      );
      return result.rows[0] ?? null;
    },

    async getProgress(playerId) {
      const id = normalizePlayerId(playerId);
      const db = await getPool();
      const result = await db.query(
        `SELECT case_id, status, attempts_count, hints_used, started_at, completed_at
         FROM bot_case_progress
         WHERE telegram_user_id = $1
         ORDER BY case_id`,
        [id],
      );
      return result.rows;
    },

    // Evidence views are optional until migration 005 is applied: a missing
    // table must not break /archive or abort an enclosing PostgreSQL transaction.
    async markViewed(playerId, caseId, evidenceId) {
      const id = normalizePlayerId(playerId);
      const normalizedCaseId = normalizeCaseId(caseId);
      const normalizedEvidenceId = String(evidenceId ?? "");
      if (!/^[a-z0-9-]{1,24}$/u.test(normalizedEvidenceId)) {
        throw new TypeError("Evidence ID must match ^[a-z0-9-]{1,24}$.");
      }
      const db = await getPool();
      let missing = false;
      await queryOptionalTable(
        db,
        `INSERT INTO public.bot_evidence_views (telegram_user_id, case_id, evidence_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (telegram_user_id, case_id, evidence_id) DO NOTHING`,
        [id, normalizedCaseId, normalizedEvidenceId],
        () => { missing = true; return null; },
      );
      return !missing;
    },

    async getViewed(playerId) {
      const id = normalizePlayerId(playerId);
      const db = await getPool();
      const result = await queryOptionalTable(
        db,
        `SELECT case_id, evidence_id
         FROM public.bot_evidence_views
         WHERE telegram_user_id = $1`,
        [id],
        () => null,
      );
      if (!result) return new Set();
      return new Set(result.rows.map((row) => `${row.case_id}:${row.evidence_id}`));
    },

    async getActiveAccess(playerId) {
      const id = normalizePlayerId(playerId);
      const db = await getPool();
      const result = await db.query(
        `SELECT tier, redeemed_at, expires_at
         FROM public.bot_access_passes
         WHERE redeemed_by_telegram_user_id = $1
           AND status = 'active'
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY redeemed_at ASC
         LIMIT 1`,
        [id],
      );
      const row = result.rows[0];
      return row ? { tier: row.tier, redeemedAt: row.redeemed_at, expiresAt: row.expires_at ?? null } : null;
    },

    async hasActiveAccess(playerId) {
      const id = normalizePlayerId(playerId);
      const db = await getPool();
      const result = await db.query(
        `SELECT 1
         FROM public.bot_access_passes
         WHERE redeemed_by_telegram_user_id = $1
           AND status = 'active'
           AND (expires_at IS NULL OR expires_at > NOW())
         LIMIT 1`,
        [id],
      );
      return result.rows.length > 0;
    },

    async redeemAccessToken(playerId, rawToken) {
      const id = normalizePlayerId(playerId);
      const normalizedToken = normalizeAccessToken(rawToken);
      if (!normalizedToken) return { status: "invalid" };

      const tokenHash = hashAccessToken(normalizedToken);
      await ensurePlayer(id);
      const db = await getPool();

      const updated = await db.query(
        `UPDATE public.bot_access_passes
         SET status = 'active',
             redeemed_by_telegram_user_id = $2,
             redeemed_at = NOW(),
             updated_at = NOW()
         WHERE token_hash = $1
           AND status = 'issued'
         RETURNING id, tier, expires_at`,
        [tokenHash, id],
      );
      if (updated.rows[0]) {
        return {
          status: "activated",
          tier: updated.rows[0].tier,
          expiresAt: updated.rows[0].expires_at ?? null,
        };
      }

      const existing = await db.query(
        `SELECT status, tier, redeemed_by_telegram_user_id, expires_at
         FROM public.bot_access_passes
         WHERE token_hash = $1`,
        [tokenHash],
      );
      const row = existing.rows[0];
      if (!row) return { status: "not_found" };
      if (row.status === "active" && String(row.redeemed_by_telegram_user_id) === id) {
        return { status: "already_active_by_you", tier: row.tier, expiresAt: row.expires_at ?? null };
      }
      if (row.status === "active") return { status: "already_used" };
      if (row.status === "revoked") return { status: "revoked" };
      return { status: "not_ready" };
    },

    async salesStats() {
      if (!analytics) return null;
      return (await (await getPool()).query(statsSql)).rows;
    },

    async salesRef(playerId) {
      if (!analytics) return null;
      const result = await (await getPool()).query(
        "SELECT funnel_ref FROM public.bot_players WHERE telegram_user_id=$1 AND chat_id=$1",
        [normalizePlayerId(playerId)],
      );
      return result.rows[0]?.funnel_ref;
    },

    async recordPricesVisit(ref) {
      if (!analytics || !validRef(ref)) return;
      await (await getPool()).query(
        "UPDATE public.bot_players SET prices_seen_at=now() WHERE funnel_ref=$1 AND prices_seen_at IS NULL", [ref],
      );
    },

    async createPaymentOrder({ orderId, orderSecretHash, tier, amountRub, visit, campaign }) {
      const db = await getPool();
      const source = typeof campaign === "string" && /^src_[A-Za-z0-9_-]{1,48}$/u.test(campaign) ? campaign : null;
      if (analytics && (validRef(visit) || source)) {
        const result = await db.query(
          `INSERT INTO public.bot_payment_orders
             (order_id, order_secret_hash, tier, amount_rub, status, funnel_ref, site_campaign)
           VALUES ($1,$2,$3,$4,'pending',
             (SELECT funnel_ref FROM public.bot_players WHERE funnel_ref=$5 AND chat_id IS NOT NULL), $6)
           RETURNING order_id, tier, amount_rub, status`,
          [orderId, orderSecretHash, tier, Number(amountRub), validRef(visit) ? visit : null, validRef(visit) ? null : source],
        );
        return result.rows[0] ?? null;
      }
      const result = await db.query(
        `INSERT INTO public.bot_payment_orders
           (order_id, order_secret_hash, tier, amount_rub, status)
         VALUES ($1, $2, $3, $4, 'pending')
         RETURNING order_id, tier, amount_rub, status`,
        [orderId, orderSecretHash, tier, Number(amountRub)],
      );
      return result.rows[0] ?? null;
    },

    async attachYooKassaPaymentId(orderId, yookassaPaymentId) {
      const db = await getPool();
      await db.query(
        `UPDATE public.bot_payment_orders
         SET yookassa_payment_id = $2,
             updated_at = NOW()
         WHERE order_id = $1`,
        [orderId, String(yookassaPaymentId)],
      );
    },

    async getPaymentOrder(orderId) {
      const db = await getPool();
      const result = await db.query(
        `SELECT order_id, order_secret_hash, tier, amount_rub, yookassa_payment_id,
                status, access_token_plaintext, paid_at
         FROM public.bot_payment_orders
         WHERE order_id = $1`,
        [orderId],
      );
      return result.rows[0] ?? null;
    },

    async getPaymentOrderByYooKassaId(yookassaPaymentId) {
      const db = await getPool();
      const result = await db.query(
        `SELECT order_id, order_secret_hash, tier, amount_rub, yookassa_payment_id,
                status, access_token_plaintext, paid_at
         FROM public.bot_payment_orders
         WHERE yookassa_payment_id = $1`,
        [String(yookassaPaymentId)],
      );
      return result.rows[0] ?? null;
    },

    async markPaymentOrderCanceled(orderId) {
      const db = await getPool();
      await db.query(
        `UPDATE public.bot_payment_orders
         SET status = 'canceled',
             updated_at = NOW()
         WHERE order_id = $1
           AND status = 'pending'`,
        [orderId],
      );
    },

    async completePaymentOrder({ orderId, yookassaPaymentId, accessToken, tokenHash, passes }) {
      const db = await getPool();
      if (typeof db.connect !== "function") {
        throw new Error("The PostgreSQL pool must support transactions.");
      }
      const passList = Array.isArray(passes) && passes.length > 0
        ? passes
        : [{ token: accessToken, tokenHash }];
      const storedPlaintext = passList.map((p) => p.token).join(",");
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query(
          `SELECT order_id, tier, status, access_token_plaintext
           FROM public.bot_payment_orders
           WHERE order_id = $1
           FOR UPDATE`,
          [orderId],
        );
        const row = locked.rows[0];
        if (!row) throw new Error("Payment order not found.");

        if (row.status === "succeeded" && row.access_token_plaintext) {
          await client.query("COMMIT");
          return {
            alreadyCompleted: true,
            tier: row.tier,
            accessToken: row.access_token_plaintext,
          };
        }

        for (let i = 0; i < passList.length; i += 1) {
          const extId = i === 0 ? String(yookassaPaymentId) : `${String(yookassaPaymentId)}#${i + 1}`;
          await client.query(
            `INSERT INTO public.bot_access_passes (token_hash, tier, status, external_payment_id)
             VALUES ($1, $2, 'issued', $3)
             ON CONFLICT (external_payment_id) DO NOTHING`,
            [passList[i].tokenHash, row.tier, extId],
          );
        }

        const updated = await client.query(
          `UPDATE public.bot_payment_orders
           SET status = 'succeeded',
               yookassa_payment_id = COALESCE(yookassa_payment_id, $2),
               access_token_plaintext = COALESCE(access_token_plaintext, $3),
               paid_at = COALESCE(paid_at, NOW()),
               updated_at = NOW()
           WHERE order_id = $1
           RETURNING tier, access_token_plaintext`,
          [orderId, String(yookassaPaymentId), storedPlaintext],
        );
        await client.query("COMMIT");
        return {
          alreadyCompleted: false,
          tier: updated.rows[0].tier,
          accessToken: updated.rows[0].access_token_plaintext,
        };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async processUpdate(updateId, handler) {
      const id = normalizeUpdateId(updateId);
      if (typeof handler !== "function") throw new TypeError("An update handler is required.");
      const db = await getPool();
      if (typeof db.connect !== "function") throw new Error("The PostgreSQL pool must support transactions.");

      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          `INSERT INTO public.bot_update_receipts (update_id)
           VALUES ($1)
           ON CONFLICT (update_id) DO NOTHING
           RETURNING update_id`,
          [id],
        );

        if (inserted.rows.length === 0) {
          const existing = await client.query(
            `SELECT actions, delivered_at
             FROM public.bot_update_receipts
             WHERE update_id = $1`,
            [id],
          );
          if (!existing.rows[0]) throw new Error("The duplicate update receipt was not visible.");
          await client.query("COMMIT");
          const receipt = existing.rows[0];
          const actions = receipt.delivered_at || !Array.isArray(receipt.actions)
            ? []
            : receipt.actions.filter((action) => action?.type !== "callbackAck");
          return { duplicate: true, actions };
        }

        const transactionStore = createPostgresProgressStore({ pool: client, inTransaction: true, analytics, case00 });
        const actions = await handler(transactionStore);
        if (!Array.isArray(actions)) throw new TypeError("The update handler must return an action array.");
        const replayableActions = actions.filter((action) => action?.type !== "callbackAck");
        await client.query(
          `UPDATE public.bot_update_receipts
           SET actions = $2::jsonb
           WHERE update_id = $1`,
          [id, JSON.stringify(replayableActions)],
        );
        await client.query("COMMIT");
        return { duplicate: false, actions };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async markUpdateDelivered(updateId) {
      const id = normalizeUpdateId(updateId);
      const db = await getPool();
      const result = await db.query(
        `UPDATE public.bot_update_receipts
         SET delivered_at = COALESCE(delivered_at, NOW()),
             actions = '[]'::jsonb
         WHERE update_id = $1`,
        [id],
      );
      return result.rowCount > 0;
    },

    async upsertPlayerMeta(playerId, { chatId = null, utmSource = null } = {}) {
      const id = normalizePlayerId(playerId);
      const cleanChatId = Number.isSafeInteger(Number(chatId)) && Number(chatId) > 0 ? String(Number(chatId)) : null;
      const cleanUtm = typeof utmSource === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(utmSource.trim())
        ? utmSource.trim()
        : null;
      const db = await getPool();
      await queryOptionalTable(
        db,
        `INSERT INTO public.bot_players (telegram_user_id, chat_id, utm_source, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (telegram_user_id)
         DO UPDATE SET
           chat_id = COALESCE(EXCLUDED.chat_id, public.bot_players.chat_id),
           utm_source = COALESCE(public.bot_players.utm_source, EXCLUDED.utm_source),
           notifications_blocked = FALSE,
           updated_at = NOW()`,
        [id, cleanChatId, cleanUtm],
        () => ({ rows: [] }),
      );
    },

    async listNotificationCandidates() {
      const db = await getPool();
      const result = await queryOptionalTable(
        db,
        `SELECT
           p.telegram_user_id,
           p.chat_id,
           ${analytics ? "p.funnel_ref," : ""}
           p.marketing_opt_in,
           p.followup_3h_sent_at,
           p.followup_24h_sent_at,
           p.last_daily_ping_case_id,
           p.notifications_blocked,
           (SELECT cp1.completed_at FROM public.bot_case_progress cp1
            WHERE cp1.telegram_user_id = p.telegram_user_id AND cp1.case_id = 1 AND cp1.status = 'completed'
            LIMIT 1) AS case1_completed_at,
           COALESCE((SELECT MAX(cp.case_id) FROM public.bot_case_progress cp
            WHERE cp.telegram_user_id = p.telegram_user_id AND cp.status = 'completed'), 0) AS max_completed_case_id,
           (SELECT ap.redeemed_at FROM public.bot_access_passes ap
            WHERE ap.redeemed_by_telegram_user_id = p.telegram_user_id
              AND ap.status = 'active'
              AND (ap.expires_at IS NULL OR ap.expires_at > NOW())
            ORDER BY ap.redeemed_at DESC LIMIT 1) AS redeemed_at
         FROM public.bot_players p
         WHERE p.chat_id IS NOT NULL AND p.notifications_blocked = FALSE`,
        [],
        () => ({ rows: [] }),
      );
      return result.rows;
    },

    async markFollowupSent(playerId, kind) {
      const id = normalizePlayerId(playerId);
      const col = kind === "3h" ? "followup_3h_sent_at" : kind === "24h" ? "followup_24h_sent_at" : null;
      if (!col) throw new RangeError("Followup kind must be '3h' or '24h'.");
      const db = await getPool();
      await db.query(
        `UPDATE public.bot_players SET ${col} = NOW(), updated_at = NOW() WHERE telegram_user_id = $1`,
        [id],
      );
    },

    async markDailyPingSent(playerId, caseId) {
      const id = normalizePlayerId(playerId);
      const cid = normalizeCaseId(caseId);
      const db = await getPool();
      await db.query(
        `UPDATE public.bot_players
         SET last_daily_ping_case_id = GREATEST(last_daily_ping_case_id, $2), updated_at = NOW()
         WHERE telegram_user_id = $1`,
        [id, cid],
      );
    },

    async markNotificationsBlocked(playerId) {
      const id = normalizePlayerId(playerId);
      const db = await getPool();
      await db.query(
        `UPDATE public.bot_players SET notifications_blocked = TRUE, updated_at = NOW() WHERE telegram_user_id = $1`,
        [id],
      );
    },

    async setMarketingOptIn(playerId, optIn) {
      const id = normalizePlayerId(playerId);
      const flag = Boolean(optIn);
      await ensurePlayer(id);
      const db = await getPool();
      await queryOptionalTable(
        db,
        `UPDATE public.bot_players
         SET marketing_opt_in = $2,
             marketing_opt_in_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE telegram_user_id = $1`,
        [id, flag],
        () => ({ rows: [] }),
      );
    },

    async close() {
      if (!suppliedPool && poolPromise) {
        const db = await poolPromise;
        await db.end();
      }
    },
  };
}
