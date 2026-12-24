import { telegramFetch } from "../telegram-transport.mjs";
// Registers, inspects, or deletes the Telegram Bot API webhook without exposing
// tokens or secrets in shell history.
//
// Usage (pass secrets via environment or `node --env-file=.env scripts/set-webhook.mjs ...`):
//   pnpm run webhook:set -- --url https://bot.example.com
//   pnpm run webhook:info
//   pnpm run webhook:delete
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BOT_COMMANDS = [
  { command: "today", description: "Получить дело на сегодня" },
  { command: "archive", description: "Архив открытых дел и улик" },
  { command: "progress", description: "Посмотреть сохранённый прогресс" },
  { command: "activate", description: "Активировать код доступа" },
  { command: "help", description: "Как играть и список команд" },
];

export function buildWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) throw new Error("Specify --url https://<your-domain> (or WEBHOOK_BASE_URL).");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Webhook URL must be a valid HTTPS URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Telegram requires an https:// URL for webhooks.");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = cleanPath.endsWith("/telegram/webhook")
    ? cleanPath
    : `${cleanPath}/telegram/webhook`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function parseWebhookArgs(argv) {
  const args = argv.filter((item) => item !== "--");
  const action = args[0] ?? "help";
  if (!["set", "info", "delete", "help", "-h", "--help"].includes(action)) {
    throw new Error(`Unknown action: ${action}. Expected: set | info | delete.`);
  }
  const options = {
    action: action === "-h" || action === "--help" ? "help" : action,
    url: process.env.WEBHOOK_BASE_URL || "",
    dropPending: false,
    skipCommands: false,
  };
  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--url") {
      options.url = String(args[++i] ?? "").trim();
    } else if (flag === "--drop-pending") {
      options.dropPending = true;
    } else if (flag === "--skip-commands") {
      options.skipCommands = true;
    } else if (flag === "--help" || flag === "-h") {
      options.action = "help";
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return options;
}

async function callTelegram(method, payload, token) {
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    const desc = result?.description ? `: ${result.description}` : "";
    throw new Error(`Telegram ${method} failed (${response.status})${desc}`);
  }
  return result.result;
}

async function main() {
  const options = parseWebhookArgs(process.argv.slice(2));
  if (options.action === "help") {
    console.log([
      "Manage the Telegram webhook and bot menu commands.",
      "",
      "Actions:",
      "  set --url https://bot.example.com [--drop-pending] [--skip-commands]",
      "  info",
      "  delete [--drop-pending]",
      "",
      "Required environment variables:",
      "  TELEGRAM_BOT_TOKEN       (all actions)",
      "  TELEGRAM_WEBHOOK_SECRET  (required for `set`)",
    ].join("\n"));
    return;
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in the environment.");

  if (options.action === "info") {
    const info = await callTelegram("getWebhookInfo", {}, token);
    console.log(JSON.stringify({
      url: info.url || "(not set)",
      has_custom_certificate: Boolean(info.has_custom_certificate),
      pending_update_count: info.pending_update_count ?? 0,
      last_error_date: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null,
      last_error_message: info.last_error_message ?? null,
      allowed_updates: info.allowed_updates ?? [],
    }, null, 2));
    return;
  }

  if (options.action === "delete") {
    await callTelegram("deleteWebhook", { drop_pending_updates: options.dropPending }, token);
    console.log("Webhook deleted.");
    return;
  }

  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!webhookSecret || !/^[A-Za-z0-9_-]{1,256}$/u.test(webhookSecret)) {
    throw new Error("Set TELEGRAM_WEBHOOK_SECRET (1–256 characters: letters, digits, _ or -).");
  }

  const webhookUrl = buildWebhookUrl(options.url);
  await callTelegram("setWebhook", {
    url: webhookUrl,
    secret_token: webhookSecret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: options.dropPending,
  }, token);
  console.log(`Webhook configured -> ${webhookUrl}`);

  if (!options.skipCommands) {
    await callTelegram("setMyCommands", { commands: BOT_COMMANDS }, token);
    console.log(`Bot menu updated (${BOT_COMMANDS.length} commands).`);
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(`Webhook command failed: ${error?.message ?? "unknown error"}`);
    process.exitCode = 1;
  });
}
