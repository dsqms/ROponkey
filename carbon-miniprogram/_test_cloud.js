// 云函数逻辑回归：用内存 stub 模拟 wx-server-sdk，真实执行云函数代码
const fs = require('fs')
const path = require('path')
const Module = require('module')

const ROOT = 'E:/tanji-miniprogram/cloudfunctions'

// ---------- 内存数据库 stub ----------
let COLLS = {}
let idc = 0
function resetDB() {
  COLLS = { accounts: [], points_ledger: [], recycles: [], goods: [], orders: [], users: [], audit_log: [], staff: [] }
  idc = 0
}

function matchCond(doc, cond) {
  for (const k in cond) {
    const c = cond[k]
    if (c && typeof c === 'object' && c.__op) {
      if (c.__op === 'gte') { if (!(doc[k] >= c.v)) return false }
      else if (c.__op === 'in') { if (c.v.indexOf(doc[k]) < 0) return false }
      else return false
    } else {
      if (doc[k] !== c) return false
    }
  }
  return true
}

function makeQuery(name, cond, order) {
  const rows = () => {
    let list = COLLS[name].filter(d => matchCond(d, cond))
    if (order) {
      list = list.slice().sort((a, b) => {
        const x = a[order.k], y = b[order.k]
        const cmp = x < y ? -1 : (x > y ? 1 : 0)
        return order.dir === 'desc' ? -cmp : cmp
      })
    }
    return list
  }
  const api = {
    where(c) { return makeQuery(name, Object.assign({}, cond, c), order) },
    orderBy(k, dir) { return makeQuery(name, cond, { k, dir: dir || 'asc' }) },
    limit() { return api },
    field() { return api },
    async get() { return { data: rows().map(d => JSON.parse(JSON.stringify(d))) } },
    async count() { return { total: rows().length } },
    async update({ data }) {
      const target = rows()
      target.forEach(d => {
        for (const k in data) {
          const v = data[k]
          if (v && typeof v === 'object' && v.__op === 'inc') d[k] = (d[k] || 0) + v.v
          else d[k] = v
        }
      })
      return { stats: { updated: target.length } }
    },
    async add({ data }) {
      const _id = 'id_' + (++idc)
      const doc = Object.assign({ _id }, data)
      COLLS[name].push(doc)
      return { _id }
    }
  }
  return api
}

const db = {
  collection(name) {
    if (!COLLS[name]) COLLS[name] = []
    const base = makeQuery(name, {})
    return Object.assign({}, base, {
      doc(id) {
        return {
          async get() {
            const d = COLLS[name].find(x => x._id === id)
            if (!d) throw new Error('not found')
            return { data: JSON.parse(JSON.stringify(d)) }
          },
          async update({ data }) {
            const d = COLLS[name].find(x => x._id === id)
            if (!d) return { stats: { updated: 0 } }
            for (const k in data) {
              const v = data[k]
              if (v && typeof v === 'object' && v.__op === 'inc') d[k] = (d[k] || 0) + v.v
              else d[k] = v
            }
            return { stats: { updated: 1 } }
          }
        }
      }
    })
  },
  command: {
    gte(v) { return { __op: 'gte', v } },
    in(v) { return { __op: 'in', v } },
    inc(v) { return { __op: 'inc', v } }
  },
  serverDate() { return new Date() },
  async createCollection() { return true },
  async startTransaction() {
    // 简化事务：直接复用 db，commit/rollback 为占位
    return {
      collection: (n) => db.collection(n),
      async commit() { return true },
      async rollback() { return true }
    }
  }
}

let CURRENT_OPENID = 'user_a'

const wxStub = {
  DYNAMIC_CURRENT_ENV: 'test-env',
  init() {},
  getWXContext() { return { OPENID: CURRENT_OPENID } },
  database() { return db }
}

// ---------- 加载器：拦截 wx-server-sdk 与 ../_shared/config ----------
const origResolve = Module._resolveFilename
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'wx-server-sdk') return '__WXSDK__'
  if (request === '../_shared/config' || request === './config') {
    return path.join(ROOT, '_shared', 'config.js')
  }
  return origResolve.call(this, request, parent, ...rest)
}
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return wxStub
  return origLoad.call(this, request, parent, isMain)
}

function loadFn(name) {
  const p = path.join(ROOT, name, 'index.js')
  delete require.cache[require.resolve(p)]
  return require(p).main
}

// ---------- 断言 ----------
let pass = 0, fail = 0
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' → ' + JSON.stringify(extra) : '')) }
}

// ================= 测试开始 =================
;(async () => {
  console.log('\n--- 1. config 计算 ---')
  const C = require(path.join(ROOT, '_shared', 'config.js'))
  t('3kg 织物 就近 = 900 分', C.calcPoints('textile', 3, 1).pts === 900, C.calcPoints('textile', 3, 1))
  t('3kg 织物 搬运 = 1170 分', C.calcPoints('textile', 3, 1.3).pts === 1170, C.calcPoints('textile', 3, 1.3))
  t('2kg 电子 近 = 1000 分', C.calcPoints('ewaste', 2, 1).pts === 1000)
  t('减排量 3kg 织物 = 9.0', C.calcPoints('textile', 3, 1).co2 === 9)
  t('单笔积分封顶 2000', C.calcPoints('ewaste', 20, 1).pts === 2000, C.calcPoints('ewaste', 20, 1))
  t('未知品类抛错', (() => { try { C.calcPoints('xxx', 1, 1); return false } catch (e) { return true } })())

  console.log('\n--- 2. initGoods ---')
  resetDB()
  CURRENT_OPENID = 'admin'
  const initGoods = loadFn('initGoods')
  const r1 = await initGoods({})
  t('初始化成功', r1.ok === true, r1)
  t('写入 5 个商品', COLLS.goods.length === 5, COLLS.goods.length)
  const r1b = await initGoods({})
  t('重复调用不重复写入', COLLS.goods.length === 5 && r1b.ok, r1b)

  console.log('\n--- 3. submitRecycle ---')
  const submit = loadFn('submitRecycle')
  CURRENT_OPENID = 'user_a'

  const s1 = await submit({ cat: 'textile', kg: 3, diff: 1.3, photo: 'cloud://x/1.jpg' })
  t('提交成功', s1.ok && !!s1.code, s1)
  t('6 位单码', /^\d{6}$/.test(s1.code), s1.code)
  t('预估 1170 分', s1.pts === 1170, s1.pts)
  t('不触发人工审核', s1.needAudit === false)

  const s2 = await submit({ cat: 'ewaste', kg: 12, diff: 1, photo: 'cloud://x/2.jpg' })
  t('12kg 触发人工审核', s2.needAudit === true, s2)

  const s3 = await submit({ cat: 'textile', kg: 25, diff: 1, photo: 'cloud://x/3.jpg' })
  t('超 20kg 拒绝', s3.ok === false, s3)

  const s4 = await submit({ cat: 'textile', kg: 3, diff: 1, photo: '' })
  t('无照片拒绝', s4.ok === false, s4)

  const s5 = await submit({ cat: 'bad', kg: 3, diff: 1, photo: 'cloud://x/5.jpg' })
  t('非法品类拒绝', s5.ok === false, s5)

  console.log('\n--- 4. verifyRecycle ---')
  const verify = loadFn('verifyRecycle')

  // 无权限账号先试
  CURRENT_OPENID = 'user_a'
  const vNoPerm = await verify({ code: s1.code, actualKg: 3 })
  t('非工作人员核验被拒', vNoPerm.ok === false && vNoPerm.code === 'NO_PERMISSION', vNoPerm)

  // 授予工作人员权限
  COLLS.staff.push({ _id: 'st1', openid: 'station_1', active: true })
  CURRENT_OPENID = 'station_1'

  const v1 = await verify({ code: s1.code, actualKg: 3 })
  t('核验成功', v1.ok === true, v1)
  t('发放 1170 分', v1.pts === 1170, v1.pts)
  t('账户自动创建并到账', (COLLS.accounts[0] || {}).balance === 1170, COLLS.accounts[0])
  t('流水写入 1 条', COLLS.points_ledger.length === 1, COLLS.points_ledger.length)
  t('回收单状态 done', COLLS.recycles.find(x => x.code === s1.code).status === 'done')

  const v1b = await verify({ code: s1.code, actualKg: 3 })
  t('重复核验被拒', v1b.ok === false, v1b)

  const v2 = await verify({ code: s2.code, actualKg: 12 })
  t('待审单不能直接核验', v2.ok === false && /人工审核/.test(v2.msg), v2)

  const v3 = await verify({ code: '000000', actualKg: 3 })
  t('无效单码拒绝', v3.ok === false, v3)

  const v4 = await verify({ code: s1.code, actualKg: 0 })
  t('重量为0拒绝', v4.ok === false, v4)

  console.log('\n--- 5. 单日上限 ---')
  // 让 user_b 累积到接近上限
  CURRENT_OPENID = 'user_b'
  const submitB = loadFn('submitRecycle')
  const codes = []
  for (let i = 0; i < 3; i++) {
    const r = await submitB({ cat: 'textile', kg: 4, diff: 1, photo: 'cloud://x/b' + i + '.jpg' })
    codes.push(r.code)
  }
  COLLS.staff.push({ _id: 'st2', openid: 'station_2', active: true })
  CURRENT_OPENID = 'station_2'
  const vr = loadFn('verifyRecycle')
  let lastOk = null
  for (const c of codes) { lastOk = await vr({ code: c, actualKg: 4 }) }
  // 4kg 织物 = 1200 分/单 × 3 = 3600 > 3000，第三单应被拦
  const accB = COLLS.accounts.find(a => a.openid === 'user_b')
  t('累计入账未超 3000', accB.balance <= 3000, { balance: accB.balance, lastOk })
  t('超上限的单被拦', lastOk.ok === false && /上限/.test(lastOk.msg), lastOk)

  console.log('\n--- 5b. auditRecycle 人工审核 ---')
  const audit = loadFn('auditRecycle')

  CURRENT_OPENID = 'user_a'
  const auditNoPerm = await audit({ action: 'list' })
  t('非工作人员查待审被拒', auditNoPerm.ok === false && auditNoPerm.code === 'NO_PERMISSION', auditNoPerm)

  CURRENT_OPENID = 'station_1'
  const auditList = await audit({ action: 'list' })
  t('工作人员可查待审列表', auditList.ok === true && Array.isArray(auditList.list), auditList)
  t('列表中含 12kg 电子单', auditList.list.some(x => x.catName === '废旧电子产品'), auditList.list)

  const pendingRec = auditList.list.find(x => x.catName === '废旧电子产品')
  const beforeBal = (COLLS.accounts.find(a => a.openid === 'user_a') || {}).balance || 0
  const ap = await audit({ action: 'approve', id: pendingRec.id, kg: 12 })
  t('审核通过发分', ap.ok === true, ap)
  // 12kg 电子 × 5.0 × 100 = 6000，封顶 2000
  t('封顶后发 2000 分', ap.pts === 2000, ap.pts)
  const afterBal = COLLS.accounts.find(a => a.openid === 'user_a').balance
  t('余额增加 2000', afterBal === beforeBal + 2000, { beforeBal, afterBal })
  t('审核日志写入', COLLS.audit_log.some(x => x.type === 'approve'))

  const ap2 = await audit({ action: 'approve', id: pendingRec.id, kg: 12 })
  t('重复审核被拒', ap2.ok === false, ap2)

  // 驳回测试
  CURRENT_OPENID = 'user_a'
  const s6 = await loadFn('submitRecycle')({ cat: 'ewaste', kg: 15, diff: 1, photo: 'cloud://x/r.jpg' })
  CURRENT_OPENID = 'station_1'
  const list2 = await audit({ action: 'list' })
  const target = list2.list.find(x => x.code === s6.code)
  const rj = await audit({ action: 'reject', id: target.id, reason: '实物不符' })
  t('驳回成功', rj.ok === true, rj)
  t('单据状态 rejected', COLLS.recycles.find(x => x.code === s6.code).status === 'rejected')
  const rj2 = await audit({ action: 'reject', id: target.id, reason: 'x' })
  t('重复驳回被拒', rj2.ok === false, rj2)

  console.log('\n--- 6. redeem + verifyCode ---')
  resetDB()
  await initGoods({})
  CURRENT_OPENID = 'user_a'
  // 手工给 user_a 加分
  COLLS.accounts.push({ _id: 'acc_a', openid: 'user_a', balance: 1200, totalIn: 1200, totalOut: 0 })

  const redeem = loadFn('redeem')
  const goods = COLLS.goods
  const g500 = goods.find(g => g.points === 500)
  const g1000 = goods.find(g => g.points === 1000)

  const rd1 = await redeem({ goodsId: g500._id })
  t('兑换成功', rd1.ok === true, rd1)
  t('兑换码 8 位', /^[A-Z0-9]{8}$/.test(rd1.code), rd1.code)
  t('余额扣 500 → 700', COLLS.accounts[0].balance === 700, COLLS.accounts[0].balance)
  t('库存减 1', COLLS.goods.find(g => g._id === g500._id).stock === 19)
  t('流水写入支出', COLLS.points_ledger.some(x => x.type === 'out' && x.amount === 500))

  const rd2 = await redeem({ goodsId: g500._id })
  t('余额足够时再兑一次成功', rd2.ok === true, rd2)
  t('余额 200', COLLS.accounts[0].balance === 200, COLLS.accounts[0].balance)

  const rd3 = await redeem({ goodsId: g1000._id })
  t('积分不足拒绝', rd3.ok === false && /不足/.test(rd3.msg), rd3)

  // 超卖：库存清零
  const gTiny = { _id: 'g_tiny', name: '测试券', type: '券', points: 100, stock: 1, offline: false }
  COLLS.goods.push(gTiny)
  const rd4 = await redeem({ goodsId: 'g_tiny' })
  const rd5 = await redeem({ goodsId: 'g_tiny' })
  t('库存1时首次兑换成功', rd4.ok === true, rd4)
  t('售罄后拒绝（不超卖）', rd5.ok === false && /售罄/.test(rd5.msg), rd5)

  console.log('\n--- 7. verifyCode 核销 ---')
  CURRENT_OPENID = 'merchant_1'
  const vc = loadFn('verifyCode')
  const c1 = await vc({ code: rd1.code })
  t('核销成功', c1.ok === true, c1)
  t('返回抵扣金额', c1.yuan === '5.00', c1.yuan)
  const c2 = await vc({ code: rd1.code })
  t('重复核销被拒', c2.ok === false && c2.used === true, c2)
  const c3 = await vc({ code: rd1.code.toLowerCase() })
  t('小写输入也能命中（已用）', c3.ok === false && c3.used === true, c3)
  const c4 = await vc({ code: 'ZZZZZZZZ' })
  t('无效码拒绝', c4.ok === false, c4)
  t('订单状态变 used', COLLS.orders.find(o => o.code === rd1.code).status === 'used')

  console.log('\n--- 8. getProfile / listGoods ---')
  CURRENT_OPENID = 'user_a'
  const gp = loadFn('getProfile')
  const p = await gp()
  t('getProfile 成功', p.ok === true, p.ok)
  t('余额正确（1200-500-500-100=100）', p.balance === 100, p.balance)
  t('含流水', Array.isArray(p.ledger) && p.ledger.length > 0)
  t('含兑换码', Array.isArray(p.orders) && p.orders.length > 0)
  t('兑换率计算', typeof p.exchangeRate === 'number', p.exchangeRate)

  const lg = loadFn('listGoods')
  const l = await lg()
  t('listGoods 成功', l.ok === true && l.list.length >= 5, l.list && l.list.length)

  console.log('\n--- 11. getHome（首页五模块聚合） ---')
  resetDB()
  CURRENT_OPENID = 'user_h'
  const nowH = new Date()
  COLLS.accounts.push({ _id: 'acc_h', openid: 'user_h', balance: 1480, totalIn: 2480, totalOut: 1000 })
  COLLS.accounts.push({ _id: 'acc_x', openid: 'user_x', balance: 3260 })
  COLLS.users.push({ _id: 'u_x', openid: 'user_x', nickname: '陈同学' })
  COLLS.users.push({ _id: 'u_h', openid: 'user_h', nickname: '林同学', avatarUrl: '' })
  COLLS.points_ledger.push(
    { openid: 'user_h', type: 'in', amount: 1170, title: '旧物回收 · 废旧纺织品 3.0kg', co2: 11.7, source: 'recycle', createdAt: new Date(nowH.getTime() - 2 * 86400000) },
    { openid: 'user_h', type: 'in', amount: 400, title: '垃圾分类打卡', co2: 4, source: 'waste', createdAt: new Date(nowH.getTime() - 3600000) },
    { openid: 'user_h', type: 'in', amount: 60, title: '绿色出行 · 骑行 3.2km', co2: 0.6, source: 'travel', km: 3.2, createdAt: new Date(nowH.getTime() - 7200000) },
    { openid: 'user_h', type: 'out', amount: 500, title: '兑换 · 食堂窗口抵现 5 元', co2: 0, createdAt: new Date(nowH.getTime() - 86400000) }
  )
  COLLS.recycles.push({ openid: 'user_h', status: 'done', createdAt: new Date(nowH.getTime() - 3 * 86400000) })
  const getHome = loadFn('getHome')
  const h = await getHome({})
  t('getHome ok', h.ok === true, h)
  t('user.nickname 来自 users 表', h.user.nickname === '林同学', h.user)
  t('account 余额 1480', h.account && h.account.balance === 1480, h.account)
  t('累计减排 11.7 + 4 + 0.6 = 16.3', h.account.co2Total === 16.3, h.account.co2Total)
  t('今日新增 400 + 60 = 460', h.account.todayPts === 460, h.account.todayPts)
  t('本周排名第 2（user_x 3260 在前）', h.account.weekRank === 2, h.account.weekRank)
  t('垃圾分类今日已打卡', h.actions[0].key === 'waste' && h.actions[0].done === true)
  t('旧物回收今日未提交 → done=false', h.actions[1].key === 'recycle' && h.actions[1].done === false)
  t('步数未同步：0 步 / goal 8000 / synced=false', h.steps.today === 0 && h.steps.goal === 8000 && h.steps.synced === false, h.steps)
  t('今日骑行 3.2km / 0.6kg / 1 次', h.travel.kmToday === 3.2 && h.travel.co2Today === 0.6 && h.travel.trips === 1, h.travel)
  t('排行榜按余额倒序，第 1 名 3260', h.rank.list.length === 2 && h.rank.list[0].rank === 1 && h.rank.list[0].pts === 3260 && h.rank.list[0].name === '陈同学', h.rank)
  t('feed 4 条', h.feed.length === 4)
  t('兑换率 500 / 1630 = 31%', h.exchangeRate === 31, h.exchangeRate)

  console.log('\n--- 12. syncSteps（步数结算） ---')
  const syncSteps = loadFn('syncSteps')
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const ts = d => Math.floor(d.getTime() / 1000)

  wxStub.getOpenData = async () => { throw new Error('no auth') }
  const st0 = await syncSteps({})
  t('未授权 → noAuth', st0.ok === false && st0.noAuth === true, st0)

  wxStub.getOpenData = async () => ({ list: [{ data: { stepInfoList: [
    { timestamp: ts(new Date(dayStart.getTime() + 3600000)), step: 3000 },
    { timestamp: ts(new Date(dayStart.getTime() + 7200000)), step: 4320 },
    { timestamp: ts(new Date(dayStart.getTime() - 86400000)), step: 5000 }
  ] } }] })
  const st1 = await syncSteps({})
  t('只算今天：7320 步 → 70 分', st1.ok && st1.today === 7320 && st1.pts === 70, st1)
  t('percent = 92', st1.percent === 92, st1.percent)
  t('账户余额 1480 → 1550', COLLS.accounts.find(a => a.openid === 'user_h').balance === 1550)
  t('写入 steps_daily', COLLS.steps_daily.length === 1 && COLLS.steps_daily[0].pts === 70)
  t('写入流水 source=steps', COLLS.points_ledger.some(x => x.openid === 'user_h' && x.source === 'steps' && x.amount === 70))
  const st2 = await syncSteps({})
  t('二次调用 already，不重复发放', st2.already === true && COLLS.accounts.find(a => a.openid === 'user_h').balance === 1550, st2)

  resetDB(); CURRENT_OPENID = 'user_z'
  wxStub.getOpenData = async () => ({ list: [{ data: { stepInfoList: [
    { timestamp: ts(new Date(dayStart.getTime() + 3600000)), step: 640 }
  ] } }] })
  const st3 = await syncSteps({})
  t('640 步 → 0 分，仍记录且不发流水', st3.ok && st3.pts === 0 && COLLS.steps_daily.length === 1 && COLLS.points_ledger.length === 0, st3)

  resetDB(); CURRENT_OPENID = 'user_h'
  wxStub.getOpenData = async () => ({ list: [{ data: { stepInfoList: [
    { timestamp: ts(new Date(dayStart.getTime() + 3600000)), step: 25000 }
  ] } }] })
  const st4 = await syncSteps({})
  t('25000 步封顶 80 分', st4.ok && st4.pts === 80 && st4.percent === 100, st4)
  const h2 = await getHome({})
  t('getHome 读到已同步步数', h2.steps.today === 25000 && h2.steps.synced === true, h2.steps)

  console.log('\n--- 13. login / updateProfile / manageGoods ---')
  resetDB()
  CURRENT_OPENID = 'user_n'
  const login = loadFn('login')
  const l1 = await login({})
  t('login 建档 isNew', l1.ok && l1.isNew === true && l1.user.nickname === '', l1)
  t('users + accounts 各一行', COLLS.users.filter(u => u.openid === 'user_n').length === 1 && COLLS.accounts.filter(a => a.openid === 'user_n').length === 1)
  const l2 = await login({})
  t('二次 login 非新建', l2.ok && l2.isNew === false, l2)

  const upd = loadFn('updateProfile')
  t('空昵称拒绝', (await upd({ nickname: '' })).ok === false)
  const u2 = await upd({ nickname: '  阿碳  ' })
  t('昵称去空格并保存', u2.ok && u2.nickname === '阿碳', u2)
  t('超长昵称拒绝', (await upd({ nickname: '一二三四五六七八九十十一十二' })).ok === false)
  t('非云存储头像拒绝', (await upd({ avatarUrl: 'https://x/y.png' })).ok === false)
  const u4 = await upd({ avatarUrl: 'cloud://env.1234/avatar/1.jpg' })
  t('云存储头像通过', u4.ok === true && u4.avatarUrl.indexOf('cloud://') === 0, u4)

  const mg = loadFn('manageGoods')
  const m0 = await mg({ action: 'list' })
  t('非 staff 无权限', m0.ok === false && m0.code === 'NO_PERMISSION', m0)
  COLLS.staff.push({ openid: 'user_n', active: true, role: 'merchant' })
  t('商户角色不能管商品', (await mg({ action: 'list' })).ok === false)
  COLLS.staff[0].role = 'ops'
  const m1 = await mg({ action: 'add', name: '咖啡券', type: '券', points: 300, stock: 10 })
  t('新增商品（默认图标）', m1.ok && COLLS.goods.length === 1 && COLLS.goods[0].icon === '🎁', m1)
  const m2 = await mg({ action: 'update', id: m1.id, stock: 3, offline: true })
  t('改库存并下架', m2.ok && COLLS.goods[0].stock === 3 && COLLS.goods[0].offline === true)
  t('积分 0 拒绝', (await mg({ action: 'update', id: m1.id, points: 0 })).ok === false)
  t('非法类型拒绝', (await mg({ action: 'add', name: 'x', type: '股票', points: 1, stock: 1 })).ok === false)
  const m4 = await mg({ action: 'list' })
  t('列表返回', m4.ok && m4.list.length === 1 && String(m4.list[0].id) === String(m1.id))

  console.log('\n========== 结果 ==========')
  console.log('PASS ' + pass + ' / FAIL ' + fail)
  process.exit(fail ? 1 : 0)
})().catch(e => { console.error('CRASH', e); process.exit(2) })
