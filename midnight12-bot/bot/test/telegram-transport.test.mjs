import test from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { telegramConnector } from "../telegram-transport.mjs";

const routes = ["socks5://user:first@primary.test:8000", "socks5://user:other@backup.test:8000"];
const telegram = { hostname: "api.telegram.org", protocol: "https:", port: 443 };

test("Telegram only connects to backup if primary tunnel fails", async () => {
  const seen = [];
  const connect = promisify(telegramConnector(routes, async proxy => {
    seen.push(proxy.host);
    if (seen.length === 1) throw new Error("unavailable");
    return proxy.host;
  }));
  assert.equal(await connect(telegram), "backup.test");
  assert.equal(await connect(telegram), "primary.test");
  assert.deepEqual(seen, ["primary.test", "backup.test", "primary.test"]);
});

test("Telegram refuses another host, cleartext or nonstandard port", async () => {
  let calls = 0;
  const connect = promisify(telegramConnector(routes, async () => ++calls));
  for (const change of [{ hostname: "api.yookassa.ru" }, { protocol: "http:" }, { port: 80 }]) {
    await assert.rejects(connect({ ...telegram, ...change }), /Unexpected Telegram/);
  }
  assert.equal(calls, 0);
});

test("Telegram does not expose proxy credentials on failure or fall back to direct", async () => {
  assert.throws(() => telegramConnector(["bad-secret"]), { message: "Invalid Telegram SOCKS5 configuration" });
  const connect = promisify(telegramConnector(routes, async proxy => { throw new Error(proxy.password); }));
  await assert.rejects(connect(telegram), { message: "Telegram proxy connection failed" });
});
