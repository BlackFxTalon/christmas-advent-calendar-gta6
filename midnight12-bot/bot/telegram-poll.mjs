import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { telegramFetch } from "./telegram-transport.mjs";

export async function pollOnce({ offset, signal, token, secret, port, request = telegramFetch, deliver = fetch }) {
  const response = await request(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ offset, timeout: 20, limit: 25, allowed_updates: ["message", "callback_query"] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
  });
  const data = await response.json();
  if (!response.ok || !data.ok || !Array.isArray(data.result)) {
    return { offset, error: "getUpdates " + response.status, retry: data.parameters?.retry_after };
  }
  for (const update of data.result) {
    if (signal.aborted) break;
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error("Invalid update");
    // The local handler persists each update and deduplicates replay after a restart.
    // Finish an in-flight delivery even if the polling service is stopping.
    const result = await deliver(`http://127.0.0.1:${port}/telegram/webhook`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(150000),
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify(update),
    });
    const receipt = await result.json();
    if (!result.ok || !receipt.ok) return { offset, error: "local delivery " + result.status };
    offset = update.update_id + 1;
    console.log("Telegram update delivered:", update.callback_query ? "callback" : "message");
  }
  return { offset };
}

async function main() {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, PORT: port = "8080" } = process.env;
  if (!token || !secret || !/^\d{1,5}$/.test(port)) throw new Error("Invalid polling configuration");
  const controller = new AbortController();
  const { signal } = controller;
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  let offset;
  let failures = 0;
  while (!signal.aborted) {
    let result;
    try {
      result = await pollOnce({ token, secret, port, signal, offset });
      offset = result.offset;
      if (!result.error) {
        failures = 0;
        continue;
      }
    } catch (error) {
      if (signal.aborted) break;
      result = { error: error.name };
    }
    const seconds = Math.max(Number(result.retry) || 0, 2 ** Math.min(++failures, 5));
    console.warn("Telegram poll failed:", result.error, "retry in seconds:", seconds);
    await delay(seconds * 1000, undefined, { signal }).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
