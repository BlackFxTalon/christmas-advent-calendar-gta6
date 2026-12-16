import {handleUpdate} from "../engine.mjs";
import {memoryBox} from "../case00-store.mjs";
import {writeFileSync} from "node:fs";
const chat={id:1,type:"private"},from={id:1};
const labels=["Новый игрок","Начал №01","Решил №01","Есть доступ"];
const scenes=[];
for(const [i,label] of labels.entries()){
 const rows=i?[{case_id:1,status:i===1?"in_progress":"completed"}]:[];
 const progressStore={box:memoryBox(),getProgress:async()=>rows,hasActiveAccess:async()=>i===3,
 markCaseIssued:async(_,n)=>{if(!rows.length)rows.push({case_id:n,status:"in_progress"})},
 recordAttempt:async()=>{rows[0].status="completed"}};
 const opts={progressStore,boxContinue:true,requireAccess:true,paymentUrl:"https://example.com"};
 const msg=text=>handleUpdate({message:{chat,from,text}},opts);
 await msg("/start src_ig_box00");
 const letter=await msg("342");
 const next=await handleUpdate({callback_query:{id:"local",from,message:{chat},data:"box:continue"}},opts);
 const solved=i<2?await msg("23:30:55"):[];
 scenes.push([letter,next.slice(1),solved]);
}
const html=`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>12 дней до полуночи · Продолжение</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#09151f;color:#f3f6fa;font:15px/1.4 system-ui}main{max-width:460px;margin:auto;background:#122231;min-height:100vh;padding:0 12px 40px}header{background:#203448;position:sticky;top:0;padding:13px;margin:0 -12px 12px;z-index:1}small{display:block;color:#a6c2da}select,button,a{font:600 14px system-ui;color:white;border:0;padding:11px;width:100%;display:block;border-radius:9px;margin:4px 0;background:#314b62;text-align:center}select{margin-top:9px;background:#102234}button:enabled,select,a{cursor:pointer}button:enabled{background:#226994}button:disabled{color:#b5c7d7}article{scroll-margin-top:135px;margin:12px 0}p{white-space:pre-wrap;background:#24394d;margin:0;padding:13px;border-radius:14px 14px 14px 2px}img,video,audio{width:100%;max-height:34vh;object-fit:contain;background:#0a151d;border-radius:12px}a{color:#a5dbff;text-decoration:none}
</style><main><header><b>Дело №00 · После разгадки</b><small>Предпросмотр · Оплата и отправка отключены</small><select aria-label="Сценарий">${labels.map(l=>'<option>'+l+'</option>').join('')}</select></header><section></section></main>
<script>
const scenes=${JSON.stringify(scenes).replaceAll('https://example.com','')};
const list=document.querySelector('section'), select=document.querySelector('select');
function add(parent,tag,text){const e=document.createElement(tag);if(text)e.textContent=text;parent.append(e);return e}
function show(step){
 const mode=select.selectedIndex;if(!step)list.replaceChildren();
 const block=add(list,'article');
 for(const a of scenes[mode][step]){
  if(a.filePath){const el=add(block,a.type==='voice'?'audio':a.type==='photo'?'img':'video');el.src='../midnight12-bot/'+a.filePath;el.controls=true;el.playsInline=true}
  add(block,'p',a.text||a.caption);
  for(const key of a.replyMarkup?.inline_keyboard.flat()||[]){
   if(key.callback_data==='box:again'){add(block,'a',key.text).href='case00-local.html';continue}
   const btn=add(block,'button',key.text);btn.disabled=key.callback_data!=='box:continue';
   btn.onclick=()=>{btn.disabled=true;show(1)};
  }
 }
 if(step===1&&mode<2){const b=add(block,'button','Показать результат верного ответа');b.onclick=()=>{b.disabled=true;show(2)}}
 if(step){block.scrollIntoView()}else window.scrollTo(0,0);
}
select.onchange=()=>show(0);show(0)
</script></html>`;
writeFileSync(new URL("../../../docs/case00-next.html", import.meta.url),html);
