// 云函数：syncSteps —— 步数同步结算
// 微信运动数据在客户端是密文，只能在云端用 cloud.getOpenData 解开，客户端拿不到明文步数 → 天然防刷
// 规则：每 1000 步 10 积分，8000 步封顶 80 积分；每人每天只能结算一次

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const GOAL = 8000
const PTS_PER_1000 = 10
const MAX_PTS = 80

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  const now = new Date()
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const todayStr = ymd(now)

  // ---- 幂等：今日已结算直接返回，不重复发放 ----
  const exist = await db.collection('steps_daily').where({ openid: OPENID, day: todayStr }).limit(1).get()
  if (exist.data.length) {
    const e = exist.data[0]
    return { ok: true, already: true, today: e.steps, pts: e.pts, goal: GOAL, percent: pct(e.steps), msg: '今日已同步过步数，明天再来' }
  }

  // ---- 读取微信运动（需用户已授权 scope.werun）----
  let stepList = []
  try {
    const od = await cloud.getOpenData({ list: ['weRunData'] })
    const d = od.list && od.list[0] && od.list[0].data
    stepList = (d && d.stepInfoList) || []
  } catch (e) {
    return { ok: false, noAuth: true, msg: '未授权微信运动，请在设置中开启' }
  }

  // 只统计今天的步数（timestamp 字段为秒级）
  let today = 0
  stepList.forEach(x => {
    const ts = x.timestamp > 1e12 ? x.timestamp : x.timestamp * 1000
    if (ts >= dayStart.getTime()) today += x.step || 0
  })

  const pts = Math.min(MAX_PTS, Math.floor(today / 1000) * PTS_PER_1000)

  // ---- 事务：写日步数 + 加分 + 流水 ----
  const transaction = await db.startTransaction()
  try {
    await transaction.collection('steps_daily').add({
      data: { openid: OPENID, day: todayStr, steps: today, pts, syncedAt: db.serverDate() }
    })

    if (pts > 0) {
      const acc = await transaction.collection('accounts').where({ openid: OPENID }).limit(1).get()
      if (acc.data.length) {
        await transaction.collection('accounts').doc(acc.data[0]._id).update({
          data: { balance: _.inc(pts), totalIn: _.inc(pts) }
        })
      } else {
        await transaction.collection('accounts').add({
          data: { openid: OPENID, balance: pts, totalIn: pts, totalOut: 0, createdAt: db.serverDate() }
        })
      }
      await transaction.collection('points_ledger').add({
        data: {
          openid: OPENID, type: 'in', amount: pts,
          title: '步数同步 · 今日 ' + today + ' 步',
          co2: 0, source: 'steps', createdAt: db.serverDate()
        }
      })
    }

    await transaction.commit()
  } catch (e) {
    await transaction.rollback()
    console.error('[syncSteps]', e)
    return { ok: false, msg: '结算失败，请稍后重试' }
  }

  return {
    ok: true, today, pts, goal: GOAL, percent: pct(today),
    msg: pts > 0 ? '同步成功，今日 ' + today + ' 步，+' + pts + ' 积分' : '同步成功，今日 ' + today + ' 步，满 1000 步开始计积分'
  }
}

function pct(steps) { return Math.min(100, Math.round((steps / GOAL) * 100)) }
function ymd(d) {
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
