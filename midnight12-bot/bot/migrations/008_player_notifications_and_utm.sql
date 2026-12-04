-- 008_player_notifications_and_utm.sql
-- Сохранение chat_id, UTM-источника (/start src_...) и статусов авто-пушей (дожим 3ч/24ч + ежедневный пинг).
-- Применять под административной ролью после 007_yookassa_orders.sql; не запускать под bot_app.

BEGIN;

ALTER TABLE public.bot_players
  ADD COLUMN IF NOT EXISTS chat_id BIGINT,
  ADD COLUMN IF NOT EXISTS utm_source TEXT CHECK (utm_source IS NULL OR length(utm_source) <= 64),
  ADD COLUMN IF NOT EXISTS followup_3h_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS followup_24h_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_daily_ping_case_id SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS notifications_blocked BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS bot_players_notifications_idx
  ON public.bot_players (telegram_user_id)
  WHERE chat_id IS NOT NULL AND notifications_blocked = FALSE;

GRANT INSERT (
  chat_id,
  utm_source,
  updated_at
) ON TABLE public.bot_players TO bot_app;

GRANT UPDATE (
  chat_id,
  utm_source,
  followup_3h_sent_at,
  followup_24h_sent_at,
  last_daily_ping_case_id,
  notifications_blocked,
  updated_at
) ON TABLE public.bot_players TO bot_app;

COMMIT;
