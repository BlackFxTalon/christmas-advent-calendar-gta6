-- 007_yookassa_orders.sql
-- Заказы оплаты через ЮKassa (Вариант B): связывают платёж с одноразовым токеном доступа.
-- Применять под административной ролью после 006_access_passes.sql; не запускать под bot_app.

BEGIN;

CREATE TABLE IF NOT EXISTS public.bot_payment_orders (
  order_id UUID PRIMARY KEY,
  order_secret_hash TEXT NOT NULL CHECK (order_secret_hash ~ '^[0-9a-f]{64}$'),
  tier TEXT NOT NULL CHECK (tier IN ('standard', 'archive')),
  amount_rub INTEGER NOT NULL CHECK (amount_rub > 0),
  yookassa_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'canceled')),
  access_token_plaintext TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS bot_payment_orders_status_idx
  ON public.bot_payment_orders (status, created_at DESC);

ALTER TABLE public.bot_payment_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.bot_payment_orders FROM PUBLIC, anon, authenticated;

CREATE POLICY bot_payment_orders_deny_api_roles
  ON public.bot_payment_orders
  AS RESTRICTIVE
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

GRANT SELECT ON TABLE public.bot_payment_orders TO bot_app;
GRANT INSERT (
  order_id,
  order_secret_hash,
  tier,
  amount_rub,
  yookassa_payment_id,
  status
) ON TABLE public.bot_payment_orders TO bot_app;
GRANT UPDATE (
  yookassa_payment_id,
  status,
  access_token_plaintext,
  paid_at,
  updated_at
) ON TABLE public.bot_payment_orders TO bot_app;

CREATE POLICY bot_payment_orders_bot_app_select
  ON public.bot_payment_orders
  FOR SELECT
  TO bot_app
  USING (true);

CREATE POLICY bot_payment_orders_bot_app_insert
  ON public.bot_payment_orders
  FOR INSERT
  TO bot_app
  WITH CHECK (status = 'pending');

CREATE POLICY bot_payment_orders_bot_app_update
  ON public.bot_payment_orders
  FOR UPDATE
  TO bot_app
  USING (true)
  WITH CHECK (status IN ('pending', 'succeeded', 'canceled'));

-- Разрешаем bot_app выпускать токен в bot_access_passes только при наличии подтверждённого external_payment_id.
GRANT INSERT (
  token_hash,
  tier,
  status,
  external_payment_id
) ON TABLE public.bot_access_passes TO bot_app;

CREATE POLICY bot_access_passes_bot_app_insert_paid
  ON public.bot_access_passes
  FOR INSERT
  TO bot_app
  WITH CHECK (status = 'issued' AND external_payment_id IS NOT NULL);

COMMIT;
