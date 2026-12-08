// 云函数：updateProfile —— 修改昵称 / 头像（只能改自己的）
// 昵称与头像来自微信的「头像昵称填写能力」：客户端拿到临时头像文件后先 uploadFile 到云存储，再把 fileID 传进来

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const NICK_MAX = 12

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const patch = {}

  if (event.nickname !== undefined) {
    const nick = String(event.nickname).replace(/\s+/g, ' ').trim()
    if (!nick) return { ok: false, msg: '昵称不能为空' }
    if (nick.length > NICK_MAX) return { ok: false, msg: '昵称最多 ' + NICK_MAX + ' 个字' }
    patch.nickname = nick
  }

  if (event.avatarUrl !== undefined) {
    const url = String(event.avatarUrl)
    if (!/^cloud:\/\//.test(url)) return { ok: false, msg: '头像必须是云存储文件' }
    if (url.length > 300) return { ok: false, msg: '头像地址非法' }
    patch.avatarUrl = url
  }

  if (!Object.keys(patch).length) return { ok: false, msg: '没有要修改的内容' }

  const u = await db.collection('users').where({ openid: OPENID }).limit(1).get()
  if (!u.data.length) return { ok: false, msg: '用户不存在，请重新进入小程序' }

  await db.collection('users').doc(u.data[0]._id).update({ data: Object.assign(patch, { updatedAt: db.serverDate() }) })

  return { ok: true, nickname: patch.nickname !== undefined ? patch.nickname : u.data[0].nickname, avatarUrl: patch.avatarUrl !== undefined ? patch.avatarUrl : u.data[0].avatarUrl }
}
