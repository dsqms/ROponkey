// 云函数：auditRecycle —— 运营审核待审回收单
// 待审单来源：超 10kg、单笔积分超 1500、或核验时触达上限
// 权限：仅 staff 白名单

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const C = require('../_shared/config')

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { action, list } = event

  // ---- 身份校验 ----
  const staff = await db.collection('staff').where({ openid: OPENID, active: true }).limit(1).get()
  if (!staff.data.length) return { ok: false, code: 'NO_PERMISSION', msg: '无审核权限' }

  // ---- 查询待审列表 ----
  if (action === 'list') {
    const r = await db.collection('recycles')
      .where({ status: 'pending_audit' })
      .orderBy('createdAt', 'asc')
      .limit(50)
      .get()

    return {
      ok: true,
      list: r.data.map(x => ({
        id: x._id,
        code: x.code,
        catName: x.catName,
        declaredKg: x.declaredKg,
        pts: x.pts,
        photo: x.photo,
        status: x.status,
        reason: x.note || (x.declaredKg > 10 ? '单笔超 10kg' : '单笔积分超阈值'),
        time: x.createdAt
      }))
    }
  }

  // ---- 通过：按用户申报重量全额发分 ----
  if (action === 'approve') {
    const { id, kg } = event
    if (!id) return { ok: false, msg: '缺少单据 ID' }

    const rec = await db.collection('recycles').doc(id).get().catch(() => null)
    if (!rec || !rec.data) return { ok: false, msg: '单据不存在' }
    if (rec.data.status !== 'pending_audit') return { ok: false, msg: '该单不在待审状态' }

    const weight = Number(kg) > 0 ? Number(kg) : rec.data.declaredKg
    if (weight > C.LIMITS.MAX_SINGLE_KG) return { ok: false, msg: '超过 20kg，请分批处理' }

    const calc = C.calcPoints(rec.data.cat, weight, rec.data.diff)

    const transaction = await db.startTransaction()
    try {
      await transaction.collection('recycles').doc(id).update({
        data: {
          status: 'done',
          statusText: '审核通过',
          actualKg: weight,
          co2: calc.co2,
          pts: calc.pts,
          verifiedBy: OPENID,
          verifiedAt: db.serverDate()
        }
      })

      const acc = await transaction.collection('accounts').where({ openid: rec.data.openid }).limit(1).get()
      if (!acc.data.length) {
        await transaction.collection('accounts').add({
          data: { openid: rec.data.openid, balance: 0, totalIn: 0, totalOut: 0, createdAt: db.serverDate() }
        })
      }
      await transaction.collection('accounts').where({ openid: rec.data.openid }).update({
        data: { balance: _.inc(calc.pts), totalIn: _.inc(calc.pts) }
      })

      await transaction.collection('points_ledger').add({
        data: {
          openid: rec.data.openid,
          type: 'in',
          amount: calc.pts,
          title: '旧物回收 · ' + rec.data.catName + ' ' + weight.toFixed(1) + 'kg（人工审核）',
          co2: calc.co2,
          refType: 'recycle',
          refId: id,
          createdAt: db.serverDate()
        }
      })

      await transaction.collection('audit_log').add({
        data: {
          type: 'approve',
          recycleId: id,
          code: rec.data.code,
          operator: OPENID,
          weight,
          pts: calc.pts,
          createdAt: db.serverDate()
        }
      })

      await transaction.commit()
    } catch (e) {
      await transaction.rollback()
      console.error('auditRecycle approve failed', e)
      return { ok: false, msg: '审核失败，请重试' }
    }

    return { ok: true, pts: calc.pts, co2: calc.co2, msg: '审核通过，已发放 ' + calc.pts + ' 积分' }
  }

  // ---- 驳回 ----
  if (action === 'reject') {
    const { id, reason } = event
    if (!id) return { ok: false, msg: '缺少单据 ID' }

    const upd = await db.collection('recycles').where({
      _id: id,
      status: 'pending_audit'
    }).update({
      data: {
        status: 'rejected',
        statusText: '审核驳回',
        verifiedBy: OPENID,
        verifiedAt: db.serverDate(),
        rejectReason: reason || '不符合回收标准'
      }
    })

    if (upd.stats.updated === 0) return { ok: false, msg: '该单已被处理' }

    await db.collection('audit_log').add({
      data: {
        type: 'reject',
        recycleId: id,
        operator: OPENID,
        reason: reason || '',
        createdAt: db.serverDate()
      }
    })

    return { ok: true, msg: '已驳回' }
  }

  return { ok: false, msg: '未知操作：' + action }
}
