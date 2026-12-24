export const validRef = value => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value);

export function tierLink(url, tier) {
  if (!/#prices(?:\?|$)/u.test(url)) return url;
  const target = new URL(url);
  target.searchParams.set("tier", tier);
  return target.href;
}

export function pricesLink(url, ref) {
  if (!validRef(ref) || !url.endsWith("#prices")) return url;
  return url + "?visit=" + ref;
}

// Aggregate orders separately so repeat purchases never inflate the player count.
export const statsSql = `
WITH sales AS (
  SELECT funnel_ref, site_campaign, count(*) AS orders, sum(amount_rub) AS rub
  FROM public.bot_payment_orders WHERE status = 'succeeded'
  GROUP BY funnel_ref, site_campaign
), funnel AS (
  SELECT 'bot' AS channel, p.utm_source AS source,
    count(*) AS starts, count(c.case_id) AS issued,
    count(*) FILTER (WHERE c.attempts_count > 0) AS tried,
    count(c.completed_at) AS solved, count(p.prices_seen_at) AS visits,
    count(s.funnel_ref) AS buyers, coalesce(sum(s.orders),0) AS orders, coalesce(sum(s.rub),0) AS rub
  FROM public.bot_players p
  LEFT JOIN public.bot_case_progress c ON c.telegram_user_id=p.telegram_user_id AND c.case_id=1
  LEFT JOIN sales s ON s.funnel_ref=p.funnel_ref
  WHERE p.chat_id IS NOT NULL OR s.funnel_ref IS NOT NULL
  GROUP BY p.utm_source
  UNION ALL
  SELECT 'site',site_campaign,0,0,0,0,0,0,orders,rub FROM sales WHERE funnel_ref IS NULL
)
SELECT * FROM funnel ORDER BY rub DESC, starts DESC, channel, source`;

const pct = (n, d) => d ? (100*n/d).toFixed(1).replace(".", ",") + "%" : "—";
const money = n => n.toLocaleString("ru-RU") + " ₽";
const keys = ["starts","issued","tried","solved","visits","buyers","orders","rub"];

export function report(rows, page = 1, prologue = []) {
  const sums = group => Object.fromEntries(keys.map(k => [k, group.reduce((v,r) => v + Number(r[k]),0)]));
  const all = sums(rows);
  const a = sums(rows.filter(r => r.channel === "bot"));
  const pages = Math.max(1, Math.ceil(rows.length/10));
  page = Math.min(page,pages);
  const lines = [
    "📊 За всё время · ЮKassa",
    "Оплачено заказов " + all.orders + " · " + money(all.rub),
    "По ссылкам бота " + a.orders + " · " + money(a.rub),
    "", "Игроки /start · " + a.starts,
    "Получили дело №01 · " + a.issued,
    "Ответили · " + a.tried + " (" + pct(a.tried,a.issued) + " от получивших)",
    "Решили · " + a.solved + " (" + pct(a.solved,a.tried) + " от ответивших)",
    "Открыли тарифы · " + a.visits,
    "Ссылок с оплатой · " + a.buyers + " (" + pct(a.buyers,a.starts) + " от стартов)",
    "", "Источники · " + page + "/" + pages,
    "Старт → выдача → ответ → решение → тарифы → с оплатой",
  ];
  for (const row of rows.slice((page-1)*10,page*10)) {
    const r = sums([row]);
    lines.push("",row.channel === "site" ? (row.source ? "Сайт · "+row.source : "Без привязки") : "Бот · "+(row.source || "без метки"));
    if (row.channel === "bot") lines.push(keys.slice(0,6).map(k=>r[k]).join(" → "));
    lines.push("Заказов " + r.orders + " · " + money(r.rub));
  }
  if (prologue.length) {
    const clicks = sumsOf("clicks");
    const solved = sumsOf("solved");
    function sumsOf(key) { return prologue.reduce((n,r) => n + Number(r[key] ?? 0), 0); }
    lines.push("", "🎵 Дело №00 · уникальные игроки",
      "Нажали кнопку перехода · " + clicks + " (" + pct(clicks,solved) + " от решивших)",
      "Старт / код / подсказка / раскрыли / нажали / впервые №01 / с оплатой");
    for (const r of prologue) {
      lines.push(r.source + " · " + [r.starts,r.tried,r.hints,r.solved,r.clicks ?? 0,r.continued,r.paid].join(" / "));
    }
  }
  if (page < pages) lines.push("", "Далее /stats " + (page+1));
  lines.push("", "Учитываются подтверждённые оплаты до возвратов. Метки сайта учитываются с согласия. Пересланная ссылка сохраняет источник.");
  return lines.join("\n");
}

// Only timestamps stay in process memory, keyed by chat. Never log the key or message text.
export function createFunnelTracker(write = console.info) {
  const waiting = new Map();
  return (action, received, sent = Date.now()) => {
    const { event, chatId } = action;
    if (!event) return;
    const data = { event, caseId: action.caseId, deliveryMs: Math.max(0, sent - received) };
    if (event === "question") {
      waiting.delete(chatId);
      if (waiting.size >= 10000) waiting.delete(waiting.keys().next().value);
      waiting.set(chatId, sent);
    } else if (waiting.has(chatId)) {
      const elapsed = received - waiting.get(chatId);
      waiting.delete(chatId);
      if (elapsed >= 0 && elapsed < 86400000) data.firstActionMs = elapsed;
    }
    write("game_funnel " + JSON.stringify(data));
  };
}
