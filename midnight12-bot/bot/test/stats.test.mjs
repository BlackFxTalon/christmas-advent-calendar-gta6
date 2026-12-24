import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { handleUpdate } from "../engine.mjs";
import { report, pricesLink, tierLink, createFunnelTracker } from "../stats.mjs";

const ref = "12345678-4321-4321-4321-123456789abc";
test("статистика только для владельца в личном чате", async (t) => {
  const saved = process.env.BOT_STATS_ADMIN_ID;
  t.after(() => {
    if (saved === undefined) delete process.env.BOT_STATS_ADMIN_ID;
    else process.env.BOT_STATS_ADMIN_ID = saved;
  });
  let calls = 0;
  const progressStore = { async salesStats() { calls++; return []; } };
  const run = (id, type, text = "/stats", chatId = id) => handleUpdate({
    message: { from: { id }, chat: { id: chatId, type }, text },
  }, { progressStore });
  delete process.env.BOT_STATS_ADMIN_ID;
  assert.deepEqual(await run(123, "private"), []);
  assert.match((await run(123, "private", "/myid"))[0].text, /123/);
  process.env.BOT_STATS_ADMIN_ID = "123";
  assert.deepEqual(await run(123, "group"), []);
  assert.deepEqual(await run(123, "private", "/stats", 456), []);
  assert.deepEqual(await run(456, "private", "/stats@mybot"), []);
  assert.equal(calls, 0);
  assert.match((await run(123, "private"))[0].text, /ЮKassa/);
  assert.equal(calls, 1);
});

test("итоги по всем страницам без дублирования игроков", () => {
  const rows = Array.from({length: 11}, (_,i) => ({
    channel:"bot", source:"src_"+i, starts:"5", issued:"5", tried:"3", solved:"2",
    visits:"2", buyers:"1", orders:"2", rub:"1980",
  }));
  const first = report(rows);
  assert.match(first, /22 · 21\s780 ₽/);
  assert.match(first, /20,0%/);
  assert.ok(first.length < 4096);
  assert.doesNotMatch(first, /src_10/);
  assert.match(report(rows,2), /src_10/);
});

test("лендинг скрывает метку до счётчика и передаёт её только с согласием", () => {
  const source = readFileSync(new URL("../../../midnight12-landing/public/cookie-consent.js", import.meta.url), "utf8");
  for (const choice of ["accepted","declined"]) {
    const url = new URL(pricesLink("https://example.com/#prices", ref));
    const calls = [];
    const window = { localStorage:{ getItem:()=>choice }, ym:()=>{} };
    const document = {scripts:[{src:"https://mc.yandex.ru/metrika/tag.js?id=114861342"}]};
    runInNewContext(source,{window,document,URLSearchParams,location:url,
      history:{replaceState:(_,__,path)=>{url.href=new URL(path,url).href;}},
      fetch:async (path,options)=>calls.push([path,JSON.parse(options.body).visit]),
    });
    assert.equal(url.hash,"#prices");
    assert.equal(window.midnightAttribution?.visit,choice==="accepted" ? ref : undefined);
    assert.deepEqual(calls,choice==="accepted" ? [["/payments/visit",ref]] : []);
  }
});

test("выбор тарифа сохраняет метку и якорь, работает без аналитики", () => {
  for (const tier of ["standard", "archive"]) {
    for (const visit of [null, ref]) {
      const link = new URL(tierLink(pricesLink("https://midnight12case.ru/#prices", visit), tier));
      assert.equal(link.searchParams.get("tier"), tier);
      assert.equal(link.hash, visit ? "#prices?visit=" + ref : "#prices");
    }
  }
});

test("воронка фиксирует первое действие один раз и не пишет личные данные", () => {
  const logs = [];
  const track = createFunnelTracker(line => logs.push(JSON.parse(line.slice(12))));
  const action = { chatId: 12345, text: "private" };
  track({...action, event: "question"}, 1000, 1700);
  track({...action, event: "invalid_format"}, 2700, 2800);
  track({...action, event: "solved"}, 3100, 3400);
  assert.deepEqual(logs, [
    {event:"question",deliveryMs:700},
    {event:"invalid_format",deliveryMs:100,firstActionMs:1000},
    {event:"solved",deliveryMs:300},
  ]);
});
