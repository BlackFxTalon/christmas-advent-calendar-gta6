import test from 'node:test'
import assert from 'node:assert/strict'
import {reply,scan} from './vk-replies.mjs'

const c = {id:42,from_id:7,date:200,text:'ШИФР'}
test('keywords and unrelated comments',()=>{
  for (const text of ['ШИФР','Шифер!','шыфр','хочу шифрр 🔥','ш и ф р','shifr','ibah','шфир','шиф'])
    assert.ok(reply('video',456239017,{...c,text}),text)
  for (const text of ['шифрование','дешифратор','Лина','123'])
    assert.equal(reply('video',456239017,{...c,text}),undefined)
})
for (const kind of ['video','wall']) test(kind+' nested community reply and deduplication',async()=>{
  const state={start:100,done:{}}
  const id=kind==='video'?456239017:1
  let count=0
  const call=async(m,p)=>{
    if(m===kind+'.getComments') return {items:[{...c,id:1,date:5},{...c,id:2,from_id:-244518860},
      {...c,id:3,thread:{items:[{from_id:-244518860}]}},{...c,id:4,reply_to_comment:1},c]}
    assert.equal(m,kind+'.createComment')
    assert.equal(p.reply_to_comment,42)
    assert.equal(p.from_group,kind==='video'?1:244518860)
    assert.equal(p.owner_id,-244518860)
    assert.equal(p[kind==='video'?'video_id':'post_id'],id)
    count++
    return 99
  }
  for(let i=0;i<2;i++) await scan(kind,id,state,call,()=>{})
  assert.equal(count,1)
})
