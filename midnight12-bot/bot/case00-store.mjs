// Only fixed column updates are interpolated. No raw answers are retained.
const changes = {
  leave: "mode='away'",
  restart: "mode='playing'",
  hint: "hinted=true",
  try: "attempted=true",
  solve: "mode='opened', attempted=true, solved_at=coalesce(solved_at,now())",
};

export function postgresBox(getPool) {
  return {
    async start(player, source) {
      await (await getPool()).query(
        `INSERT INTO public.bot_case00 (telegram_user_id,source) VALUES ($1,$2)
         ON CONFLICT (telegram_user_id) DO UPDATE SET mode='playing'`, [player, source]);
    },
    async mode(player) {
      const result = await (await getPool()).query(
        "SELECT mode FROM public.bot_case00 WHERE telegram_user_id=$1 FOR UPDATE", [player]);
      return result.rows[0]?.mode;
    },
    async continueOnce(player) {
      const result = await (await getPool()).query(
        `UPDATE public.bot_case00 SET mode='away', continued_at=coalesce(continued_at,now())
         WHERE telegram_user_id=$1 AND mode='opened' AND solved_at IS NOT NULL RETURNING source`, [player]);
      return result.rows[0]?.source;
    },
    async event(player, action) {
      if (!Object.hasOwn(changes, action)) throw new Error("Unknown prologue event");
      await (await getPool()).query(
        `UPDATE public.bot_case00 SET ${changes[action]} WHERE telegram_user_id=$1 AND mode<>'away'`, [player]);
    },
    async stats() {
      const result = await (await getPool()).query(`
        SELECT b.source, count(*) AS starts, count(*) FILTER (WHERE b.attempted) AS tried,
          count(*) FILTER (WHERE b.hinted) AS hints, count(b.solved_at) AS solved,
          count(b.continued_at) AS clicks,
          count(*) FILTER (WHERE c.started_at >= b.continued_at) AS continued,
          count(*) FILTER (WHERE c.started_at >= b.solved_at AND EXISTS (
            SELECT 1 FROM public.bot_payment_orders o WHERE o.funnel_ref=p.funnel_ref
              AND o.status='succeeded' AND o.paid_at >= c.started_at
          )) AS paid
        FROM public.bot_case00 b
        LEFT JOIN public.bot_players p USING (telegram_user_id)
        LEFT JOIN public.bot_case_progress c ON c.telegram_user_id=b.telegram_user_id AND c.case_id=1
        GROUP BY b.source ORDER BY b.source`);
      return result.rows;
    },
  };
}

export function memoryBox() {
  const modes = new Map();
  const sources = new Map();
  return {
    start(player, source) {
      if (!sources.has(player)) sources.set(player, source);
      modes.set(player, "playing");
    },
    continueOnce(player) {
      if (modes.get(player) !== "opened") return;
      modes.set(player, "away");
      return sources.get(player);
    },
    mode(player) { return modes.get(player); },
    event(player, action) {
      if (action === "leave") modes.set(player, "away");
      if (action === "restart") modes.set(player, "playing");
      if (action === "solve") modes.set(player, "opened");
    },
  };
}
