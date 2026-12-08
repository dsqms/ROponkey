// 云函数：getHome —— 首页五大模块的聚合接口（一次调用拉全，首页不再分模块请求）
// 返回结构与 pages/index/index.js 的 data 字段一一对应：
//   user / account → ① 数据看板      actions → ② 快捷打卡
//   steps          → ③ 步数同步      travel  → ④ 绿色出行
//   rank / feed    → ⑤ 环保动态      exchangeRate → 兑换率健康度（沿用原首页指标）

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const STEP_GOAL = 8000

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  const now = new Date()
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000)
  const todayStr = ymd(now)

  const [accRes, userRes, ledgerRes, rankRes, stepRes, recRes] = await Promise.all([
    db.collection('accounts').where({ openid: OPENID }).limit(1).get(),
    db.collection('users').where({ openid: OPENID }).limit(1).get().catch(() => ({ data: [] })),
    db.collection('points_ledger')
      .where({ openid: OPENID })
      .orderBy('createdAt', 'desc')
      .field({ type: true, amount: true, title: true, co2: true, source: true, km: true, createdAt: true })
      .limit(100)
      .get(),
    // 周榜：按余额倒序取前 10。
    // 生产建议：由发分云函数同步维护 accounts.weeklyPoints，再按它排序，这里就能显示真正的"本周"榜
    db.collection('accounts').orderBy('balance', 'desc').field({ openid: true, balance: true, nickname: true }).limit(10).get(),
    // 步数集合可能尚未初始化：查不到就当 0 步，不能让整个首页挂掉
    db.collection('steps_daily').where({ openid: OPENID, day: todayStr }).limit(1).get().catch(() => ({ data: [] })),
    db.collection('recycles').where({ openid: OPENID, createdAt: _.gte(dayStart) }).field({ status: true }).limit(10).get()
  ])

  const account = accRes.data[0] || { balance: 0, totalIn: 0, totalOut: 0 }
  const ledger = ledgerRes.data

  // ---- 用户资料：本人昵称头像 + 榜单昵称，统一从 users 表取 ----
  const me = userRes.data[0] || {}
  const rankIds = rankRes.data.map(x => x.openid).filter(Boolean)
  let nameMap = {}
  if (rankIds.length) {
    const ur = await db.collection('users').where({ openid: _.in(rankIds) }).field({ openid: true, nickname: true }).limit(50).get()
    ur.data.forEach(u => { nameMap[u.openid] = u.nickname })
  }

  // ---- ① 数据看板：累计减排 / 今日新增 / 本周排名 ----
  let co2Total = 0, todayPts = 0, weekIn = 0, weekOut = 0
  ledger.forEach(x => {
    const t = x.createdAt ? new Date(x.createdAt) : null
    if (x.type === 'in') {
      co2Total += x.co2 || 0
      if (t && t >= dayStart) todayPts += x.amount || 0
      if (t && t >= weekAgo) weekIn += x.amount || 0
    } else if (t && t >= weekAgo) {
      weekOut += x.amount || 0
    }
  })

  let weekRank = 0
  rankRes.data.forEach((u, i) => { if (u.openid === OPENID) weekRank = i + 1 })

  // ---- ② 快捷打卡：今日是否已完成 ----
  const hasWaste = ledger.some(x => x.type === 'in' && x.source === 'waste' && x.createdAt && new Date(x.createdAt) >= dayStart)
  const hasRecycle = recRes.data.length > 0

  // ---- ③ 步数同步 ----
  const sd = stepRes.data[0] || null

  // ---- ④ 绿色出行：今日骑行里程与减排 ----
  let kmToday = 0, co2Today = 0, trips = 0
  ledger.forEach(x => {
    if (x.type === 'in' && x.source === 'travel' && x.createdAt && new Date(x.createdAt) >= dayStart) {
      kmToday += x.km || 0
      co2Today += x.co2 || 0
      trips += 1
    }
  })

  return {
    ok: true,
    user: { nickname: me.nickname || mask(OPENID), avatarUrl: me.avatarUrl || '', unread: 0 },

    account: {
      balance: account.balance || 0,
      co2Total: Math.round(co2Total * 100) / 100,
      todayPts,
      weekRank
    },

    actions: [
      { key: 'waste', done: hasWaste },
      { key: 'recycle', done: hasRecycle }
    ],

    steps: {
      today: sd ? sd.steps : 0,
      goal: STEP_GOAL,
      synced: !!sd
    },

    travel: { kmToday: Math.round(kmToday * 10) / 10, co2Today: Math.round(co2Today * 100) / 100, trips },

    rank: {
      period: '本周',
      list: rankRes.data.map((u, i) => ({ rank: i + 1, name: nameMap[u.openid] || mask(u.openid), pts: u.balance || 0 }))
    },

    feed: ledger.slice(0, 5).map(x => ({
      type: x.type, amount: x.amount, title: x.title, time: fmt(x.createdAt)
    })),

    exchangeRate: weekIn > 0 ? Math.round((weekOut / weekIn) * 100) : 0
  }
}

function mask(id) {
  const s = String(id || '')
  return s ? '同学 ' + s.slice(-4).toUpperCase() : '同学'
}
function ymd(d) {
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
function fmt(d) {
  if (!d) return '—'
  const t = new Date(d)
  const p = n => String(n).padStart(2, '0')
  return p(t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes())
}
