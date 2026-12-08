// 云函数：redeem —— 积分兑换
// 关键：扣余额 + 扣库存 + 生兑换码 必须在事务里，否则出现超扣或超卖

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 去掉易混的 I O 0 1
const genCode = () => {
  let s = ''
  for (let i = 0; i < 8; i++) s += CHARS[Math.floor(Math.random() * CHARS.length)]
  return s
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { goodsId } = event
  if (!goodsId) return { ok: false, msg: '缺少商品 ID' }

  // ---- 取商品 ----
  const g = await db.collection('goods').doc(goodsId).get().catch(() => null)
  if (!g || !g.data) return { ok: false, msg: '商品不存在' }

  const goods = g.data
  if (goods.offline) return { ok: false, msg: '该商品已下架' }
  if (goods.stock <= 0) return { ok: false, msg: '已售罄' }

  // ---- 取账户 ----
  const acc = await db.collection('accounts').where({ openid: OPENID }).limit(1).get()
  if (!acc.data.length) return { ok: false, msg: '账户不存在，请先完成一次回收' }

  const account = acc.data[0]
  if (account.balance < goods.points) {
    return {
      ok: false,
      msg: '积分不足，还差 ' + (goods.points - account.balance) + ' 积分'
    }
  }

  const code = genCode()

  const transaction = await db.startTransaction()
  try {
    // 重读余额，缩小并发窗口
    const accTx = await transaction.collection('accounts').doc(account._id).get()
    if (accTx.data.balance < goods.points) {
      await transaction.rollback()
      return { ok: false, msg: '积分不足' }
    }

    const gTx = await transaction.collection('goods').doc(goodsId).get()
    if (gTx.data.stock <= 0) {
      await transaction.rollback()
      return { ok: false, msg: '已售罄' }
    }

    await transaction.collection('accounts').doc(account._id).update({
      data: { balance: _.inc(-goods.points), totalOut: _.inc(goods.points) }
    })

    await transaction.collection('goods').doc(goodsId).update({
      data: { stock: _.inc(-1) }
    })

    await transaction.collection('orders').add({
      data: {
        openid: OPENID,
        goodsId,
        goodsName: goods.name,
        points: goods.points,
        code,
        status: 'unused',
        statusText: '未使用',
        createdAt: db.serverDate(),
        usedAt: null,
        usedBy: ''
      }
    })

    await transaction.collection('points_ledger').add({
      data: {
        openid: OPENID,
        type: 'out',
        amount: goods.points,
        title: '兑换 · ' + goods.name,
        co2: 0,
        refType: 'order',
        refId: code,
        createdAt: db.serverDate()
      }
    })

    await transaction.commit()
  } catch (e) {
    await transaction.rollback()
    console.error('redeem transaction failed', e)
    return { ok: false, msg: '兑换失败，请重试' }
  }

  return {
    ok: true,
    code,
    name: goods.name,
    points: goods.points,
    yuan: (goods.points * 0.01).toFixed(2),
    msg: '兑换成功，兑换码 ' + code
  }
}
