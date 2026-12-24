-- Independent of the 12 calendar cases. Deploy after 010, before enabling BOT_CASE00.
BEGIN;
CREATE TABLE public.bot_case00 (
  telegram_user_id bigint PRIMARY KEY CHECK (telegram_user_id > 0),
  source text NOT NULL CHECK (source IN ('src_case00', 'src_vk_case00', 'src_ig_box00')),
  mode text NOT NULL DEFAULT 'playing' CHECK (mode IN ('playing', 'opened', 'away')),
  started_at timestamptz NOT NULL DEFAULT now(),
  attempted boolean NOT NULL DEFAULT false,
  hinted boolean NOT NULL DEFAULT false,
  solved_at timestamptz,
  CHECK (solved_at IS NULL OR attempted)
);
ALTER TABLE public.bot_case00 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bot_case00 FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT (telegram_user_id, source), UPDATE (mode, attempted, hinted, solved_at)
  ON public.bot_case00 TO bot_app;
CREATE POLICY bot_case00_app ON public.bot_case00 TO bot_app USING (true) WITH CHECK (true);
COMMIT;
