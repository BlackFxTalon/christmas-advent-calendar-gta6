-- 009_marketing_opt_in.sql
-- Явное согласие на напоминания после бесплатного Дела №01 (ч. 1 ст. 18 ФЗ «О рекламе», ст. 15 152-ФЗ).
-- Применять под административной ролью после 008_player_notifications_and_utm.sql; не запускать под bot_app.

BEGIN;

ALTER TABLE public.bot_players
  ADD COLUMN IF NOT EXISTS marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS marketing_opt_in_at TIMESTAMPTZ;

GRANT UPDATE (
  marketing_opt_in,
  marketing_opt_in_at,
  updated_at
) ON TABLE public.bot_players TO bot_app;

COMMIT;
