BEGIN;
ALTER TABLE public.bot_case00 ADD COLUMN continued_at timestamptz;
GRANT UPDATE (continued_at) ON public.bot_case00 TO bot_app;
COMMIT;
