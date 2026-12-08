// 云函数：verifyCode —— 商户核销兑换码
// 关键：一次性，重复核销必须拒绝，并返回首次核销时间

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const code = String(event.code || '').trim().toUpperCase()
  if (!code) return { ok: false, msg: '请输入兑换码' }

  const r = await db.collection('orders').where({ code }).limit(1).get()
  if (!r.data.length) return { ok: false, msg: '兑换码不存在，请核对后重试' }

  const order = r.data[0]
  if (order.status === 'used') {
    return {
      ok: false,
      used: true,
      msg: '该码已被使用',
      detail: order.goodsName + ' · 核销于 ' + fmt(order.usedAt)
    }
  }
  if (order.status === 'refunded') return { ok: false, msg: '该码已退款作废' }

  // 条件更新：只有 status 仍为 unused 才更新成功，天然防并发重复核销
  const upd = await db.collection('orders').where({
    code,
    status: 'unused'
  }).update({
    data: { status: 'used', statusText: '已使用', usedAt: db.serverDate(), usedBy: OPENID }
  })

  if (upd.stats.updated === 0) {
    return { ok: false, used: true, msg: '该码刚被使用，请刷新' }
  }

  return {
    ok: true,
    name: order.goodsName,
    points: order.points,
    yuan: (order.points * 0.01).toFixed(2),
    msg: '核销成功'
  }
}

function fmt(d) {
  if (!d) return '—'
  const t = new Date(d)
  const p = n => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
}
