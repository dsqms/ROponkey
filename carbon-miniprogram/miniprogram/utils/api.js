// 统一云函数调用封装 + Mock 降级
// Mock 模式下 UI 完全可跑，便于无云环境时预览与答辩演示

const app = getApp()

// ---------------- Mock 数据 ----------------
const MOCK = {
  balance: 1480, totalIn: 2480, totalOut: 1000, co2: 24.7, weekIn: 2480, weekOut: 1000,
  ledger: [
    { type: 'out', amount: 500, title: '兑换 · 食堂窗口抵现 5 元', co2: 0, time: '12-03 11:42' },
    { type: 'out', amount: 500, title: '兑换 · 校园超市 10 元券', co2: 0, time: '12-01 18:20' },
    { type: 'in', amount: 1170, title: '旧物回收 · 废旧纺织品 3.0kg', co2: 11.7, time: '11-30 16:05' },
    { type: 'in', amount: 400, title: '旧物回收 · 废旧书籍 4.0kg', co2: 4.0, time: '11-28 15:10' },
    { type: 'in', amount: 910, title: '旧物回收 · 废旧纺织品 2.3kg', co2: 8.97, time: '11-25 17:32' }
  ],
  orders: [
    { code: 'H7KQ2M9P', name: '校园超市 10 元券', points: 1000, status: 'unused', time: '12-01 18:20', usedAt: '—' },
    { code: 'B4XN8RTY', name: '食堂窗口抵现 5 元', points: 500, status: 'used', time: '12-03 11:42', usedAt: '12-03 12:05' }
  ],
  recycles: [
    { code: '381920', catName: '废旧纺织品', declaredKg: 3.0, actualKg: 3.0, status: 'done', statusText: '核验通过', pts: 1170, time: '11-30 16:05' }
  ]
}

const MOCK_GOODS = [
  { id: 'g1', name: '食堂窗口抵现 5 元', type: '抵现', points: 500, stock: 20, icon: '🍚', desc: '一食堂 3 号窗口 · 单次最多抵 10 元' },
  { id: 'g2', name: '校园超市 10 元券', type: '券', points: 1000, stock: 10, icon: '🛒', desc: 'XX 超市收银台 · 全场通用' },
  { id: 'g3', name: '二手教材《数据结构》', type: '实物', points: 300, stock: 5, icon: '📘', desc: '平台自营 · 回收点自提' },
  { id: 'g4', name: '二手教材《高等数学》', type: '实物', points: 800, stock: 5, icon: '📗', desc: '平台自营 · 回收点自提' },
  { id: 'g5', name: '碳迹首批徽章', type: '虚拟', points: 200, stock: 999, icon: '🌱', desc: '个人主页展示 · 限量供应' }
]

let mockState = null
function getMock() {
  if (!mockState) {
    mockState = JSON.parse(JSON.stringify(MOCK))
    mockState.stepsSynced = false   // 今日步数是否已结算
    mockState.steps = 5320
  }
  return mockState
}

// 首页 · 排行榜 / 用户信息（静态演示数据）
const MOCK_RANK = [
  { rank: 1, name: '陈同学', pts: 3260 },
  { rank: 2, name: '周同学', pts: 2870 },
  { rank: 3, name: '吴同学', pts: 2140 },
  { rank: 4, name: '林同学', pts: 1480 }
]
const MOCK_USER = { nickname: '林同学', unread: 2 }

function isMock() {
  const a = getApp()
  return !a || !a.globalData || a.globalData.useMock
}

// ---------------- 调用入口 ----------------
// app.globalData.backend 决定走哪条通道：
//   useMock: true          → 内存 Mock，不联任何后端
//   backend: 'http'        → 自建 Node 后端（E:\tanji-server）+ MySQL，本文件默认
//   backend: 'cloud'       → 微信云开发（cloudfunctions/ 目录）
async function call(name, data = {}) {
  if (isMock()) return mockCall(name, data)

  const g = getApp().globalData
  if (g.backend === 'http') return httpCall(name, data)

  try {
    const res = await wx.cloud.callFunction({ name, data })
    return res.result || { ok: false, msg: '云函数无返回' }
  } catch (e) {
    console.error('[callFunction]', name, e)
    return { ok: false, msg: '网络异常，请重试（' + name + '）' }
  }
}

// ---------------- HTTP 通道（自建后端） ----------------
// 模拟器（开发者工具）用 127.0.0.1；真机预览自动切到电脑的局域网 IP，手机须与电脑同一 Wi-Fi
// 开发者工具里需勾选「详情 → 本地设置 → 不校验合法域名」（http + 非 443 端口必须）
let loginPromise = null

function baseUrl() {
  const g = getApp().globalData
  let isDevtools = false
  try { isDevtools = wx.getSystemInfoSync().platform === 'devtools' } catch (e) { /* ignore */ }
  return (isDevtools ? g.baseUrl : (g.baseUrlPhone || g.baseUrl)).replace(/\/$/, '')
}

function deviceId() {
  let id = wx.getStorageSync('tanji_device')
  if (!id) {
    id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
    wx.setStorageSync('tanji_device', id)
  }
  return id
}

function request(url, data, token) {
  return new Promise(resolve => {
    wx.request({
      url, method: 'POST', data,
      header: { 'Content-Type': 'application/json', Authorization: token ? 'Bearer ' + token : '' },
      success: res => resolve(res.data),
      fail: () => resolve(null)
    })
  })
}

// 登录：wx.login 拿 code → 后端换 openid → 存 token（并发调用共用同一个 Promise）
function ensureLogin() {
  if (loginPromise) return loginPromise
  loginPromise = new Promise(resolve => {
    wx.login({
      success: r => {
        request(baseUrl() + '/api/login', { code: r.code, deviceId: deviceId() }).then(res => {
          if (res && res.ok && res.token) {
            wx.setStorageSync('tanji_token', res.token)
            wx.setStorageSync('tanji_isdev', !!res.isDev)
            resolve(res.token)
          } else {
            resolve(null)
          }
        })
      },
      fail: () => resolve(null)
    })
  })
  const clear = () => { loginPromise = null }
  loginPromise.then(clear, clear)
  return loginPromise
}

// 后端不可达 → 自动切「演示模式」
// 为什么需要：体验版在真机上会强制校验合法域名，本地 http://127.0.0.1 必然打不通。
// 降级后 UI 与交互流程照常可用，数据只存在本机（内存 Mock），不会污染数据库。
function enterDemo(reason) {
  const g = getApp() && getApp().globalData
  if (!g || g.demoMode) return
  g.demoMode = true
  g.useMock = true
  console.warn('[碳迹] ' + reason + '，已切到演示模式')
  wx.showToast({ title: '演示模式 · 数据存本机', icon: 'none', duration: 2600 })
}

async function httpCall(name, data) {
  let token = wx.getStorageSync('tanji_token')
  if (!token) token = await ensureLogin()
  if (!token) {
    enterDemo('登录失败')
    return mockCall(name, data)
  }

  let res = await request(baseUrl() + '/api/' + name, data, token)
  // token 过期 → 重新登录一次再重试
  if (res && res.code === 'NO_AUTH') {
    token = await ensureLogin()
    if (token) res = await request(baseUrl() + '/api/' + name, data, token)
  }
  if (!res) {
    enterDemo('请求失败')
    return mockCall(name, data)
  }
  return res
}

function serverIsDev() { return !!wx.getStorageSync('tanji_isdev') }

// 头像上传：读成 base64 走统一接口（后端落到 uploads/ 目录，返回可访问 URL）
function uploadAvatar(filePath) {
  if (isMock()) return Promise.resolve({ ok: true, url: filePath })
  return new Promise(resolve => {
    wx.getFileSystemManager().readFile({
      filePath, encoding: 'base64',
      success: r => {
        const ext = (filePath.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z]/g, '')
        call('uploadAvatar', { ext, data: r.data }).then(resolve)
      },
      fail: () => resolve({ ok: false, msg: '读取头像失败' })
    })
  })
}

// ---------------- Mock 实现 ----------------
function mockCall(name, data) {
  const s = getMock()
  return new Promise(resolve => {
    setTimeout(() => {
      switch (name) {
        case 'getProfile':
          resolve({ ok: true, ...s, openid: 'mock_openid', user: { nickname: MOCK_USER.nickname, avatarUrl: MOCK_USER.avatarUrl || '' } })
          break

        // 首页聚合：五模块一次返回，字段与云函数 getHome 对齐
        case 'getHome': {
          const todayIn = s.ledger
            .filter(x => x.type === 'in' && x.time === '刚刚')
            .reduce((sum, x) => sum + x.amount, 0)
          const me = MOCK_RANK.find(x => x.name === MOCK_USER.nickname)
          resolve({
            ok: true,
            user: MOCK_USER,
            account: { balance: s.balance, co2Total: s.co2, todayPts: todayIn, weekRank: me ? me.rank : 0 },
            actions: [
              { key: 'waste', done: false },
              { key: 'recycle', done: s.recycles.some(x => x.time === '刚刚') }
            ],
            steps: { today: s.steps, goal: 8000, synced: s.stepsSynced },
            travel: { kmToday: 3.2, co2Today: 0.6, trips: 1 },
            rank: { period: '本周', list: MOCK_RANK },
            feed: s.ledger.slice(0, 5),
            exchangeRate: s.weekIn > 0 ? Math.round((s.weekOut / s.weekIn) * 100) : 0
          })
          break
        }

        case 'syncSteps': {
          if (s.stepsSynced) {
            return resolve({ ok: true, already: true, today: s.steps, pts: 60, goal: 8000, msg: '今日已同步过步数，明天再来' })
          }
          s.stepsSynced = true
          s.steps = 6320
          s.balance += 60
          s.totalIn += 60
          s.ledger.unshift({ type: 'in', amount: 60, title: '步数同步 · 今日 6320 步', co2: 0, time: '刚刚' })
          resolve({ ok: true, today: 6320, pts: 60, goal: 8000, msg: '同步成功，今日 6320 步，+60 积分' })
          break
        }

        case 'updateProfile': {
          if (data.nickname !== undefined) MOCK_USER.nickname = data.nickname
          if (data.avatarUrl !== undefined) MOCK_USER.avatarUrl = data.avatarUrl
          resolve({ ok: true, user: { nickname: MOCK_USER.nickname, avatarUrl: MOCK_USER.avatarUrl || '' } })
          break
        }

        case 'manageGoods': {
          if (data.action === 'list') return resolve({ ok: true, list: MOCK_GOODS.map(g => Object.assign({ offline: false }, g)) })
          if (data.action === 'add') {
            const g = { id: 'g' + (MOCK_GOODS.length + 1), name: data.name, type: data.type, points: Number(data.points), stock: Number(data.stock), icon: data.icon || '🎁', desc: data.desc || '' }
            MOCK_GOODS.push(g)
            return resolve({ ok: true, id: g.id, msg: '已上架「' + g.name + '」' })
          }
          const g = MOCK_GOODS.find(x => x.id === data.id)
          if (!g) return resolve({ ok: false, msg: '商品不存在' })
          ;['name', 'points', 'stock'].forEach(k => { if (data[k] !== undefined) g[k] = data[k] })
          if (data.offline !== undefined) g.offline = !!data.offline
          resolve({ ok: true, msg: '已保存' })
          break
        }

        case 'listGoods':
          resolve({ ok: true, list: MOCK_GOODS.filter(g => !g.offline) })
          break

        case 'submitRecycle': {
          const cfg = require('./config.js')
          const c = cfg.calcPoints(data.cat, Number(data.kg), data.diff)
          const code = String(Math.floor(Math.random() * 900000) + 100000)
          const needAudit = Number(data.kg) > 10
          s.recycles.unshift({
            code, catName: cfg.CATEGORIES[data.cat].name,
            declaredKg: Number(data.kg), actualKg: 0,
            status: needAudit ? 'pending_audit' : 'pending_verify',
            statusText: needAudit ? '人工审核中' : '待回收点核验',
            pts: c.pts, time: '刚刚'
          })
          resolve({
            ok: true, code, pts: c.pts, co2: c.co2, needAudit,
            msg: needAudit ? '回收单 ' + code + ' 已提交，需人工审核' : '回收单 ' + code + ' 已提交，请送到回收点核验'
          })
          break
        }

        case 'redeem': {
          const g = MOCK_GOODS.find(x => x.id === data.goodsId)
          if (!g) return resolve({ ok: false, msg: '商品不存在' })
          if (s.balance < g.points) return resolve({ ok: false, msg: '积分不足，还差 ' + (g.points - s.balance) })
          if (g.stock <= 0) return resolve({ ok: false, msg: '已售罄' })

          const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
          let code = ''
          for (let i = 0; i < 8; i++) code += CH[Math.floor(Math.random() * CH.length)]

          s.balance -= g.points
          s.totalOut += g.points
          g.stock -= 1
          s.orders.unshift({ code, name: g.name, points: g.points, status: 'unused', time: '刚刚', usedAt: '—' })
          s.ledger.unshift({ type: 'out', amount: g.points, title: '兑换 · ' + g.name, co2: 0, time: '刚刚' })
          resolve({ ok: true, code, name: g.name, points: g.points, yuan: (g.points / 100).toFixed(2), msg: '兑换成功，兑换码 ' + code })
          break
        }

        case 'verifyCode': {
          const code = String(data.code || '').trim().toUpperCase()
          const o = s.orders.find(x => x.code === code)
          if (!o) return resolve({ ok: false, msg: '兑换码不存在，请核对后重试' })
          if (o.status === 'used') return resolve({ ok: false, used: true, msg: '该码已被使用', detail: o.name + ' · 核销于 ' + o.usedAt })
          o.status = 'used'
          o.usedAt = '刚刚'
          resolve({ ok: true, name: o.name, points: o.points, yuan: (o.points / 100).toFixed(2), msg: '核销成功' })
          break
        }

        case 'verifyRecycle': {
          const r = s.recycles.find(x => x.code === String(data.code))
          if (!r) return resolve({ ok: false, msg: '单码无效，请核对用户出示的回收单' })
          if (r.status === 'done') return resolve({ ok: false, msg: '该单已核验过，请勿重复发放' })
          if (r.status === 'pending_audit') return resolve({ ok: false, msg: '该单在人工审核队列，请联系运营人员' })

          const cfg = require('./config.js')
          const key = Object.keys(cfg.CATEGORIES).find(k => cfg.CATEGORIES[k].name === r.catName) || 'textile'
          const c = cfg.calcPoints(key, Number(data.actualKg), 1)
          r.status = 'done'
          r.statusText = '核验通过'
          r.actualKg = Number(data.actualKg)
          r.pts = c.pts
          s.balance += c.pts
          s.totalIn += c.pts
          s.ledger.unshift({ type: 'in', amount: c.pts, title: '旧物回收 · ' + r.catName + ' ' + Number(data.actualKg).toFixed(1) + 'kg', co2: c.co2, time: '刚刚' })
          resolve({ ok: true, catName: r.catName, actualKg: Number(data.actualKg), pts: c.pts, co2: c.co2, msg: '核验通过，已发放 ' + c.pts + ' 积分' })
          break
        }

        case 'auditRecycle': {
          if (data.action === 'list') {
            const list = s.recycles
              .filter(x => x.status === 'pending_audit')
              .map((x, i) => ({ id: 'r' + i, code: x.code, catName: x.catName, declaredKg: x.declaredKg, pts: x.pts, reason: '单笔超 10kg', photo: '' }))
            return resolve({ ok: true, list })
          }
          const rec = s.recycles.find(x => x.code === data.code || x.id === data.id)
          if (data.action === 'approve') {
            if (rec) {
              rec.status = 'done'
              rec.statusText = '审核通过'
              s.balance += rec.pts
              s.totalIn += rec.pts
            }
            resolve({ ok: true, msg: '审核通过' })
          } else {
            if (rec) { rec.status = 'rejected'; rec.statusText = '审核驳回' }
            resolve({ ok: true, msg: '已驳回' })
          }
          break
        }

        default:
          resolve({ ok: false, msg: '未知接口：' + name })
      }
    }, 260)
  })
}

module.exports = {
  call,
  getProfile: () => call('getProfile'),
  getHome: () => call('getHome'),
  syncSteps: d => call('syncSteps', d || {}),
  listGoods: () => call('listGoods'),
  submitRecycle: d => call('submitRecycle', d),
  redeem: d => call('redeem', d),
  verifyCode: d => call('verifyCode', d),
  verifyRecycle: d => call('verifyRecycle', d),
  auditRecycle: d => call('auditRecycle', d),
  updateProfile: d => call('updateProfile', d),
  manageGoods: d => call('manageGoods', d),
  uploadAvatar,
  serverIsDev,
  isMock
}
