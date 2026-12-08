// 云函数：verifyRecycle —— 回收点核验并发放积分
// 关键：整个「改回收单状态 + 加积分 + 写流水」必须在事务里完成
// 否则会出现「单子核验了但积分没到账」这种脏数据

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const C = require('../_shared/config')

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { code, actualKg } = event

  // ---- ① 身份校验：仅白名单内的工作人员可核验 ----
  const staff = await db.collection('staff').where({ openid: OPENID, active: true }).limit(1).get()
  if (!staff.data.length) {
    return { ok: false, code: 'NO_PERMISSION', msg: '无核验权限，请联系管理员开通' }
  }
  const stationOpenid = OPENID

  const weight = Number(actualKg)
  if (!(weight > 0)) return { ok: false, msg: '请填写实称重量' }
  if (weight > C.LIMITS.MAX_SINGLE_KG) return { ok: false, msg: '超过 20kg，请分批或联系运营' }

  // ---- 定位回收单 ----
  const r = await db.collection('recycles').where({ code: String(code) }).limit(1).get()
  if (!r.data.length) return { ok: false, msg: '单码无效，请核对用户出示的回收单' }

  const rec = r.data[0]
  if (rec.status === 'done') return { ok: false, msg: '该单已核验过，请勿重复发放' }
  if (rec.status === 'rejected') return { ok: false, msg: '该单已被驳回' }
  if (rec.status === 'pending_audit') return { ok: false, msg: '该单在人工审核队列，请联系运营人员' }

  // ---- 计算实得积分 ----
  const calc = C.calcPoints(rec.cat, weight, rec.diff)

  // ---- 单日 / 单月上限再校验（防止累积绕过） ----
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0)

  const dayAgg = await db.collection('points_ledger').where({
    openid: rec.openid, type: 'in', createdAt: _.gte(dayStart)
  }).field({ amount: true }).get()

  const monthAgg = await db.collection('points_ledger').where({
    openid: rec.openid, type: 'in', createdAt: _.gte(monthStart)
  }).field({ amount: true }).get()

  const sum = arr => arr.reduce((s, x) => s + (x.amount || 0), 0)
  const dayIn = sum(dayAgg.data)
  const monthIn = sum(monthAgg.data)

  if (dayIn + calc.pts > C.LIMITS.MAX_DAY_POINTS) {
    return { ok: false, msg: '该用户今日入账将超上限 ' + C.LIMITS.MAX_DAY_POINTS + '，本单请转人工审核' }
  }
  if (monthIn + calc.pts > C.LIMITS.MAX_MONTH_POINTS) {
    return { ok: false, msg: '该用户本月入账将超上限，本单请转人工审核' }
  }

  // ---- 事务：改单 + 加分 + 流水 ----
  const transaction = await db.startTransaction()
  try {
    await transaction.collection('recycles').doc(rec._id).update({
      data: {
        status: 'done',
        statusText: '核验通过',
        actualKg: weight,
        co2: calc.co2,
        pts: calc.pts,
        verifiedBy: stationOpenid,
        verifiedAt: db.serverDate()
      }
    })

    // 账户不存在则创建
    const acc = await transaction.collection('accounts').where({ openid: rec.openid }).limit(1).get()
    if (!acc.data.length) {
      await transaction.collection('accounts').add({
        data: { openid: rec.openid, balance: 0, totalIn: 0, totalOut: 0, createdAt: db.serverDate() }
      })
    }
    await transaction.collection('accounts').where({ openid: rec.openid }).update({
      data: {
        balance: _.inc(calc.pts),
        totalIn: _.inc(calc.pts)
      }
    })

    await transaction.collection('points_ledger').add({
      data: {
        openid: rec.openid,
        type: 'in',
        amount: calc.pts,
        title: '旧物回收 · ' + rec.catName + ' ' + weight.toFixed(1) + 'kg',
        co2: calc.co2,
        refType: 'recycle',
        refId: rec._id,
        createdAt: db.serverDate()
      }
    })

    await transaction.commit()
  } catch (e) {
    await transaction.rollback()
    console.error('verifyRecycle transaction failed', e)
    return { ok: false, msg: '核验失败，请重试' }
  }

  return {
    ok: true,
    catName: rec.catName,
    actualKg: weight,
    pts: calc.pts,
    co2: calc.co2,
    msg: '核验通过，已发放 ' + calc.pts + ' 积分'
  }
}
