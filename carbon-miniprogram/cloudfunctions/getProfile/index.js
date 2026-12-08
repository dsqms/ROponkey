// 云函数：getProfile —— 一次性拉取首页/我的页所需的聚合数据
// 合并成一次调用，减少小程序端的请求次数

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  const [accRes, ledgerRes, codeRes, recRes] = await Promise.all([
    db.collection('accounts').where({ openid: OPENID }).limit(1).get(),
    db.collection('points_ledger').where({ openid: OPENID }).orderBy('createdAt', 'desc').limit(30).get(),
    db.collection('orders').where({ openid: OPENID }).orderBy('createdAt', 'desc').limit(20).get(),
    db.collection('recycles').where({ openid: OPENID }).orderBy('createdAt', 'desc').limit(20).get()
  ])

  const account = accRes.data[0] || { balance: 0, totalIn: 0, totalOut: 0 }

  // 累计减排量
  let co2 = 0
  ledgerRes.data.forEach(x => { if (x.type === 'in' && x.co2) co2 += x.co2 })

  // 本周发放/消耗，用于算兑换率
  const now = new Date()
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000)
  let weekIn = 0, weekOut = 0
  ledgerRes.data.forEach(x => {
    const t = new Date(x.createdAt)
    if (t >= weekAgo) {
      if (x.type === 'in') weekIn += x.amount
      else weekOut += x.amount
    }
  })

  return {
    ok: true,
    openid: OPENID,
    balance: account.balance || 0,
    totalIn: account.totalIn || 0,
    totalOut: account.totalOut || 0,
    co2: Math.round(co2 * 100) / 100,
    weekIn,
    weekOut,
    exchangeRate: weekIn > 0 ? Math.round((weekOut / weekIn) * 100) : 0,
    ledger: ledgerRes.data.map(x => ({
      type: x.type,
      amount: x.amount,
      title: x.title,
      co2: x.co2 || 0,
      time: fmt(x.createdAt)
    })),
    orders: codeRes.data.map(x => ({
      code: x.code,
      name: x.goodsName,
      points: x.points,
      status: x.status,
      time: fmt(x.createdAt),
      usedAt: fmt(x.usedAt)
    })),
    recycles: recRes.data.map(x => ({
      code: x.code,
      catName: x.catName,
      declaredKg: x.declaredKg,
      actualKg: x.actualKg,
      status: x.status,
      statusText: x.statusText,
      pts: x.pts,
      time: fmt(x.createdAt)
    }))
  }
}

function fmt(d) {
  if (!d) return '—'
  const t = new Date(d)
  const p = n => String(n).padStart(2, '0')
  return `${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
}
