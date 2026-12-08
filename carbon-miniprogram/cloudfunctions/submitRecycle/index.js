// 云函数：submitRecycle —— 学生提交回收单
// 职责：校验输入 → 生成 6 位单码 → 判定是否需人工审核 → 写入回收单表
// 不下发积分（积分只能由回收点核验后发放）

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const C = require('../_shared/config')

const genCode = () => String(Math.floor(Math.random() * 900000) + 100000)

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { cat, kg, diff, photo, note } = event

  // ---- 入参校验 ----
  const c = C.CATEGORIES[cat]
  if (!c) return { ok: false, msg: '品类不正确' }

  const weight = Number(kg)
  if (!(weight > 0)) return { ok: false, msg: '重量必须大于 0' }
  if (weight > C.LIMITS.MAX_SINGLE_KG) {
    return { ok: false, msg: '单笔最多计 ' + C.LIMITS.MAX_SINGLE_KG + 'kg，请分批提交或到回收点现场称重' }
  }
  if (!photo || typeof photo !== 'string') return { ok: false, msg: '缺少物品照片' }

  // ---- 频次限制：同一用户每日最多提交 5 单 ----
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const todayCount = await db.collection('recycles').where({
    openid: OPENID,
    createdAt: _.gte(dayStart)
  }).count()

  if (todayCount.total >= 5) {
    return { ok: false, msg: '今日提交已达 5 单，明天再来吧' }
  }

  // ---- 计算预估积分 ----
  const preview = C.calcPoints(cat, weight, diff)

  // ---- 是否需人工审核：超 10kg 或 单笔积分超 1500 ----
  const needAudit = weight > 10 || preview.pts > 1500

  const doc = {
    openid: OPENID,
    code: genCode(),
    cat,
    catName: c.name,
    declaredKg: weight,
    actualKg: 0,
    co2: preview.co2,
    pts: preview.pts,
    diff: diff || C.DIFFICULTY.NEAR,
    photo,
    note: note || '',
    status: needAudit ? 'pending_audit' : 'pending_verify',
    statusText: needAudit ? '人工审核中' : '待回收点核验',
    createdAt: db.serverDate(),
    day: new Date().toISOString().slice(0, 10),
    verifiedBy: '',
    verifiedAt: null
  }

  const res = await db.collection('recycles').add({ data: doc })

  return {
    ok: true,
    id: res._id,
    code: doc.code,
    pts: doc.pts,
    co2: doc.co2,
    needAudit,
    msg: needAudit
      ? '回收单 ' + doc.code + ' 已提交，超过 10kg 需人工审核'
      : '回收单 ' + doc.code + ' 已提交，请送到回收点核验'
  }
}
