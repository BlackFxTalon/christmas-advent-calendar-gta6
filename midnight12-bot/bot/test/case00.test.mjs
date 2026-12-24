import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { handleUpdate } from "../engine.mjs";
import { memoryBox } from "../case00-store.mjs";
import { report } from "../stats.mjs";

function createPlayer(progressStore = { box: memoryBox() }, id = 1001, type = "private") {
  const chat = { type, id: type === "private" ? id : -777 };
  const from = { id };
  const options = { boxContinue:false, progressStore, requireAccess: true, paymentUrl: "https://example.com/#prices" };
  return {
    say: (text, reply_to_message) => handleUpdate({ message: { chat, from, text, reply_to_message } }, options),
    tap: data => handleUpdate({ callback_query: { message: { chat }, id: "cb", from, data } }, options),
  };
}
function standalone(actions) {
  assert.doesNotMatch(JSON.stringify(actions), /https?:|₽|buy|optin|№01|оплат|тариф|подписк/iu);
  for (const a of actions) {
    if (a.filePath) assert.ok(existsSync(new URL("../../" + a.filePath, import.meta.url)));
  }
}

test("№00 · первый запуск без продажи, повтор, подсказка, шифр и сообщение", async () => {
  const { say, tap } = createPlayer();
  const start = await say("/start src_ig_box00");
  assert.deepEqual(start.map(a=>a.type), ["video"]);
  assert.match(start[0].caption, /Послание Лины/u);
  assert.match(start[0].caption, /девять нот/u);
  const [listen, hint] = start[0].replyMarkup.inline_keyboard.flat();
  const again = await tap(listen.callback_data);
  assert.deepEqual(again.slice(1), start);
  const tip = await tap(hint.callback_data);
  assert.match(tip[1].text, /правой группы/u);
  const bad = await say("abc");
  const wrong = await say("123");
  const reversed = await say("243", {caption:start[0].caption});
  assert.match(bad[0].text, /три цифры/u);
  assert.match(wrong[0].text, /Код не подошёл/u);
  assert.match(reversed[0].text, /другого конца/u);
  const all = [...start,...again,...tip,...bad,...wrong,...reversed,...await say("/help")];
  assert.doesNotMatch(JSON.stringify(all), /342|letter\.png/);
  const answer = await say("3 4 2");
  assert.equal(answer.length,1);
  assert.equal(answer[0].type,"photo");
  assert.match(answer[0].caption,/автоответчик/u);
  const replay = await tap(answer[0].replyMarkup.inline_keyboard[0][0].callback_data);
  assert.deepEqual(replay.slice(1), start);
  standalone([...all,...answer,...replay,...await say("342")]);
});

test("№00 · обычный запуск возвращает игрока к основному делу, старая кнопка его не переключает", async () => {
  const visits = [];
  const row = {case_id:1,status:"in_progress"};
  const store = {
    box: memoryBox(), getProgress: async () => [row],
    markCaseIssued: async (_,n)=>visits.push(n),
    recordAttempt: async (_,n)=>visits.push(n),
  };
  const {say,tap} = createPlayer(store);
  await say("/start src_case00");
  await say("342");
  assert.deepEqual(visits,[]);
  await say("/start");
  assert.deepEqual(visits,[1]);
  assert.match((await tap("box:listen"))[1].text,/case00/);
  await say("23:36:00");
  assert.deepEqual(visits,[1,1]);
});

test("№00 · повторный визит после дела №01 без доступа не вызывает экран покупки", async () => {
  const store={box:memoryBox(),getProgress:async()=>[{case_id:1,status:"completed"}],hasActiveAccess:async()=>false};
  const {say} = createPlayer(store);
  assert.match((await say("/today"))[0].text,/990/u);
  for (const entry of ["/start src_ig_box00","/start src_vk_case00","/case00"]) {
    const [opening]=await say(entry);
    assert.equal(opening.type,"video");
    standalone([opening,...await say("/hint"),...await say("342")]);
  }
});

test("№00 · состояния игроков изолированы, группе и отключённой ветке не выдаются материалы", async () => {
  const store={box:memoryBox()};
  const a=createPlayer(store,11), b=createPlayer(store,12);
  await a.say("/case00");
  await b.say("/case00");
  await a.say("342");
  assert.equal((await b.say("243"))[0].type,"message");
  assert.equal(store.box.mode("12"),"playing");
  assert.equal(store.box.mode("11"),"opened");
  assert.equal((await createPlayer(store,13,"group").say("/case00"))[0].type,"message");
  assert.equal(store.box.mode("13"),undefined);
  assert.match((await createPlayer({}).say("/start src_ig_box00"))[0].text,/недоступно/u);
});

test("№00 · отдельная строка статистики не увеличивает продажи", () => {
  const output=report([],1,[{source:"src_ig_box00", starts:15,tried:12,hints:4,solved:10,clicks:7,continued:5,paid:2}]);
  assert.match(output,/src_ig_box00 · 15 \/ 12 \/ 4 \/ 10 \/ 7 \/ 5 \/ 2/);
  assert.match(output,/Оплачено заказов 0/u);
});

for (const state of ["new", "started", "locked", "paid"]) {
  test("№00 → продолжение · " + state, async () => {
    const rows = state === "new" ? [] : [{case_id:1,status:state==="started"?"in_progress":"completed"}];
    const visits = [];
    const progressStore = {
      box:memoryBox(), getProgress:async()=>rows, hasActiveAccess:async()=>state==="paid",
      markCaseIssued:async(_,n)=>visits.push(n),
      upsertPlayerMeta:async(_,m)=>visits.push(m.utmSource),
    };
    const options={progressStore,boxContinue:true,requireAccess:true,paymentUrl:"https://example.com/#prices"};
    const from={id:123},chat={id:123,type:"private"};
    const msg=text=>handleUpdate({message:{chat,from,text}},options);
    const tap=()=>handleUpdate({callback_query:{message:{chat},from,id:"a",data:"box:continue"}},options);
    await msg("/start src_ig_box00");
    assert.equal((await tap()).length,1);
    const result=await msg("342");
    assert.deepEqual(result.map(a=>a.type),["photo","message"]);
    assert.equal(result[1].replyMarkup.inline_keyboard[0][0].callback_data,"box:continue");
    assert.deepEqual(visits,[]);
    const actions=await tap();
    assert.equal(visits[0],"src_ig_box00");
    if(state==="locked") assert.match(actions[1].text,/990/u);
    else {
      assert.equal(visits[1],state==="paid"?2:1);
      assert.doesNotMatch(JSON.stringify(actions),/990|12 дней до полуночи/u);
    }
    assert.equal((await tap()).length,1);
    assert.equal(visits.length,state==="locked"?1:2);
  });
}
