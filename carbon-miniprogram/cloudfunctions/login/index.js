// 云函数：login —— 用户进入小程序时调用一次
// 职责：users / accounts 不存在则创建（幂等），返回用户资料与 openid
// 所有写操作都在云端完成，客户端拿不到数据库权限

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  const u = await db.collection('users').where({ openid: OPENID }).limit(1).get()
  let user, isNew = false

  if (u.data.length) {
    user = u.data[0]
    await db.collection('users').doc(user._id).update({ data: { lastLoginAt: db.serverDate() } })
  } else {
    isNew = true
    const res = await db.collection('users').add({
      data: { openid: OPENID, nickname: '', avatarUrl: '', role: 'student', createdAt: db.serverDate(), lastLoginAt: db.serverDate() }
    })
    user = { _id: res._id, openid: OPENID, nickname: '', avatarUrl: '' }
  }

  // 账户不存在则建一个空账户，后续发分云函数直接 inc
  const acc = await db.collection('accounts').where({ openid: OPENID }).limit(1).get()
  if (!acc.data.length) {
    await db.collection('accounts').add({
      data: { openid: OPENID, balance: 0, totalIn: 0, totalOut: 0, co2: 0, createdAt: db.serverDate() }
    })
  }

  return {
    ok: true,
    openid: OPENID,
    isNew,
    user: { nickname: user.nickname || '', avatarUrl: user.avatarUrl || '', role: user.role || 'student' }
  }
}
