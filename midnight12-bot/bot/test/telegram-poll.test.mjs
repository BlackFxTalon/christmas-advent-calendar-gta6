import test from "node:test";
import assert from "node:assert/strict";
import { pollOnce } from "../telegram-poll.mjs";

const config = {
  signal: new AbortController().signal, token: "test", secret: "local", port: 8080,
  request: async (_, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.allowed_updates, ["message", "callback_query"]);
    assert.equal(body.offset, undefined);
    return Response.json({ ok: true, result: [
      { update_id: 50, message: {} }, { update_id: 53, callback_query: {} },
    ] });
  },
};

test("polling forwards commands and buttons locally before confirming", async () => {
  const ids = [];
  const result = await pollOnce({ ...config, deliver: async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8080/telegram/webhook");
    assert.equal(options.headers["x-telegram-bot-api-secret-token"], "local");
    ids.push(JSON.parse(options.body).update_id);
    return Response.json({ ok: true });
  } });
  assert.deepEqual(ids, [50, 53]);
  assert.equal(result.offset, 54);
});

test("an unsuccessful delivery stays queued", async () => {
  const result = await pollOnce({ ...config, deliver: async (_, options) =>
    JSON.parse(options.body).update_id === 50 ? Response.json({ ok: true })
      : Response.json({ ok: false }, { status: 500 }) });
  assert.equal(result.offset, 51);
  assert.ok(result.error);
});

test("polling respects Telegram retry_after and preserves offset", async () => {
  const result = await pollOnce({ ...config, offset: 51, request: async () =>
    Response.json({ ok: false, parameters: { retry_after: 40 } }, { status: 429 }) });
  assert.equal(result.offset, 51);
  assert.equal(result.retry, 40);
});
