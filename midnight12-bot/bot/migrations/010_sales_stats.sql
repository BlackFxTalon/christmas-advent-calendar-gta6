BEGIN;
ALTER TABLE public.bot_players
  ADD COLUMN IF NOT EXISTS funnel_ref uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS prices_seen_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS players_funnel_ref ON public.bot_players(funnel_ref);
ALTER TABLE public.bot_payment_orders
  ADD COLUMN IF NOT EXISTS funnel_ref uuid REFERENCES public.bot_players(funnel_ref) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS site_campaign varchar(52);
GRANT UPDATE (prices_seen_at) ON public.bot_players TO bot_app;
GRANT INSERT (funnel_ref, site_campaign) ON public.bot_payment_orders TO bot_app;
COMMIT;
