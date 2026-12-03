-- 006_access_passes.sql
-- Одноразовые токены доступа (deep-link ?start=p_<token> или /activate <token>).
-- Поддерживает подарочный сценарий (покупатель ≠ игрок) и хранит только SHA-256 хэш токена.
-- Применять под административной ролью после 001–004; не запускать под bot_app.

BEGIN;

CREATE TABLE IF NOT EXISTS public.bot_access_passes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('standard', 'archive')),
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('pending', 'issued', 'active', 'revoked')),
  external_payment_id TEXT UNIQUE,
  redeemed_by_telegram_user_id BIGINT REFERENCES public.bot_players (telegram_user_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  redeemed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status = 'active') = (redeemed_by_telegram_user_id IS NOT NULL)),
  CHECK ((status = 'active') = (redeemed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS bot_access_passes_user_idx
  ON public.bot_access_passes (redeemed_by_telegram_user_id)
  WHERE status = 'active';

ALTER TABLE public.bot_access_passes ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.bot_access_passes FROM PUBLIC, anon, authenticated;

CREATE POLICY bot_access_passes_deny_api_roles
  ON public.bot_access_passes
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

-- bot_app может только проверять доступ и активировать уже выпущенный токен.
-- Выпуск новых токенов (INSERT) и удаление (DELETE) намеренно недоступны роли bot_app:
-- коды выпускаются отдельно через CLI (scripts/generate-access-codes.mjs) под админ-ролью.
GRANT SELECT ON TABLE public.bot_access_passes TO bot_app;
GRANT UPDATE (
  status,
  redeemed_by_telegram_user_id,
  redeemed_at,
  expires_at,
  updated_at
) ON TABLE public.bot_access_passes TO bot_app;

CREATE POLICY bot_access_passes_bot_app_select
  ON public.bot_access_passes
  FOR SELECT
  TO bot_app
  USING (true);

CREATE POLICY bot_access_passes_bot_app_update
  ON public.bot_access_passes
  FOR UPDATE
  TO bot_app
  USING (status = 'issued')
  WITH CHECK (status = 'active' AND redeemed_by_telegram_user_id IS NOT NULL);

COMMIT;
