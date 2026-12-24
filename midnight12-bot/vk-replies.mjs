import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const group = 244518860
const keyword = /(?:^|[^\p{L}\p{N}])(?:[шщ]\s*[иыі]?\s*ф\s*[еэио]?[рp]+|шиф|шфир|шриф|sh[iy]fe?r+|ibat?h)(?![\p{L}\p{N}])/iu
const replies = [
  '🔎 Первое дело открыто! Начните расследование бесплатно',
  '🔐 Кодовое слово принято! Вот ваше первое дело',
  '🕵️ Куда исчезла Лина? Изучите улики в бесплатном деле'
]

export function reply(kind, id, c) {
  if (!(c.from_id > 0 && c.id > 0) || c.deleted || c.reply_to_comment || c.parents_stack?.length ||
      !keyword.test(c.text || '') || c.thread?.items?.some(x => x.from_id === -group)) return
  return {
    owner_id: -group, [kind === 'video' ? 'video_id' : 'post_id']: id,
    from_group: kind === 'video' ? 1 : group, reply_to_comment: c.id,
    message: replies[c.id % 3] + ' 👉 https://midnight12case.ru/?utm_source=vk&utm_medium=comment#demo'
  }
}

async function api(method, params, token) {
  await sleep(500)
  const res = await fetch('https://api.vk.com/method/' + method, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(12000),
    body:new URLSearchParams({...params, access_token:token, v:'5.199'})
  })
  const data = await res.json()
  if (!res.ok || data.error || !data.response) throw new Error('VK ' + (data.error?.error_code ?? res.status))
  return data.response
}

export async function scan(kind, id, state, call, save) {
  const list = await call(kind+'.getComments', {owner_id:-group,
    [kind==='video'?'video_id':'post_id']:id, count:100, sort:'desc', thread_items_count:10})
  for (const c of list.items) {
    const key = [kind,id,c.id].join(':')
    if (c.date < state.start || state.done[key]) continue
    const params = reply(kind,id,c)
    if (!params) continue
    const result = await call(kind+'.createComment', params)
    state.done[key] = result.comment_id || result
    save()
    console.log('replied',key,state.done[key])
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = 'state.json'
  const state = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) :
    {start:Math.floor(Date.now()/1000),done:{}}
  const save = () => {
    writeFileSync(file+'.tmp',JSON.stringify(state),{mode:0o600})
    renameSync(file+'.tmp',file)
  }
  save()
  const targets = [456239017,456239018,456239019,456239020,456239021].map(id=>['video',id])
  targets.push(['wall',1])
  for (;;) {
    if (existsSync('token')) {
      const token = readFileSync('token','utf8').trim()
      for (const [kind,id] of targets) {
        try { await scan(kind,id,state,(m,p)=>api(m,p,token),save) }
        catch (e) {
          console.error(kind,id,/^VK \d+$/.test(e.message)?e.message:'request failed')
          if (e.message==='VK 5') break
        }
      }
    }
    await sleep(20000)
  }
}
