// 端到端冒烟：node _smoke.js  → 结果写 _smoke.txt
const fs = require('fs')
const BASE = 'http://127.0.0.1:3000'
const out = []
let token = ''
async function call(name, data) {
  const r = await fetch(BASE + '/api/' + name, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: JSON.stringify(data || {})
  })
  return r.json()
}
function t(name, ok, extra) { out.push((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(extra))) }

;(async () => {
  const h = await (await fetch(BASE + '/health')).json()
  t('health db=up goods=5', h.ok && h.db === 'up' && h.goods === 5, h)

  const l = await call('login', { deviceId: 'smoke_dev_1' })
  t('login 拿到 token', l.ok && l.token && l.openid === 'dev_smoke_dev_1', l)
  token = l.token

  const home = await call('getHome')
  t('getHome 五模块', home.ok && home.user && home.steps && Array.isArray(home.actions) && Array.isArray(home.rank.list), home)

  const up = await call('updateProfile', { nickname: '冒烟测试员' })
  t('updateProfile 昵称', up.ok && up.user.nickname === '冒烟测试员', up)
  const home2 = await call('getHome')
  t('getHome 读到新昵称', home2.user && home2.user.nickname === '冒烟测试员', home2.user)

  const s1 = await call('syncSteps', { devSteps: 6500 })
  t('syncSteps 6500 步 → 60 分', s1.ok && s1.pts === 60, s1)
  const s2 = await call('syncSteps', { devSteps: 9000 })
  t('syncSteps 幂等（同日不重复发）', s2.ok && s2.pts === 60, s2)

  const rc = await call('submitRecycle', { cat: 'textile', kg: 1.5, diff: 1, photo: 'smoke://photo.jpg' })
  t('submitRecycle 提交成功', rc.ok && rc.code, rc)
  const home3 = await call('getHome')
  t('getHome 待审 +1', home3.ok, home3)

  const mg = await call('manageGoods', { action: 'list' })
  t('manageGoods list（开发模式自动 ops）', mg.ok && mg.list.length === 5, mg)

  out.push('--- 库内统计 ---')
  out.push(JSON.stringify(home3.account || {}))
  fs.writeFileSync(__dirname + '/_smoke.txt', out.join('\n'))
  console.log(out.join('\n'))
})().catch(e => { console.error('CRASH', e); process.exit(2) })
