// 云函数：manageGoods —— 商品 / 券的后台管理（仅运营白名单）
// action: list | add | update
// 权限：staff 集合里 active:true 的 openid；若该账号有 role 字段，则只有 admin / ops 能管商品
//        （商户、回收点账号只管核销核验，不该改库存与定价）

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const TYPES = ['抵现', '券', '实物', '虚拟']

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = event.action || 'list'

  const staff = await db.collection('staff').where({ openid: OPENID, active: true }).limit(1).get()
  if (!staff.data.length) return { ok: false, code: 'NO_PERMISSION', msg: '无管理权限' }
  const role = staff.data[0].role
  if (role && role !== 'admin' && role !== 'ops') {
    return { ok: false, code: 'NO_PERMISSION', msg: '当前账号角色（' + role + '）不能管理商品' }
  }

  const col = db.collection('goods')

  // ---- 列表 ----
  if (action === 'list') {
    const res = await col.orderBy('createdAt', 'desc').limit(100).get()
    // 与 listGoods / HTTP 后端同口径：对外给 id，不暴露 _id
    return { ok: true, list: res.data.map(x => Object.assign({}, x, { id: x._id })) }
  }

  // ---- 新增 ----
  if (action === 'add') {
    const g = normalize(event)
    if (g.err) return { ok: false, msg: g.err }
    const res = await col.add({ data: Object.assign(g.data, { offline: false, createdAt: db.serverDate() }) })
    return { ok: true, id: res._id, msg: '已上架「' + g.data.name + '」' }
  }

  // ---- 修改（积分 / 库存 / 上下架 / 名称 / 描述） ----
  if (action === 'update') {
    if (!event.id) return { ok: false, msg: '缺少商品 id' }
    const g = normalize(event, true)
    if (g.err) return { ok: false, msg: g.err }
    const patch = g.data
    if (event.offline !== undefined) patch.offline = !!event.offline
    if (!Object.keys(patch).length) return { ok: false, msg: '没有要修改的内容' }

    const res = await col.doc(event.id).update({ data: Object.assign(patch, { updatedAt: db.serverDate() }) })
    if (!res.stats || res.stats.updated === 0) return { ok: false, msg: '商品不存在' }
    return { ok: true, msg: '已保存' }
  }

  return { ok: false, msg: '未知操作：' + action }
}

// 入参校验；partial=true 时只校验传了的字段
function normalize(e, partial) {
  const out = {}
  const has = k => e[k] !== undefined

  if (!partial || has('name')) {
    const name = String(e.name || '').trim()
    if (!name || name.length > 30) return { err: '名称需 1~30 字' }
    out.name = name
  }
  if (!partial || has('type')) {
    if (TYPES.indexOf(e.type) < 0) return { err: '类型必须是：' + TYPES.join(' / ') }
    out.type = e.type
  }
  if (!partial || has('points')) {
    const p = Number(e.points)
    if (!Number.isInteger(p) || p < 1 || p > 100000) return { err: '积分需为 1~100000 的整数' }
    out.points = p
  }
  if (!partial || has('stock')) {
    const s = Number(e.stock)
    if (!Number.isInteger(s) || s < 0 || s > 99999) return { err: '库存需为 0~99999 的整数' }
    out.stock = s
  }
  if (has('icon')) out.icon = String(e.icon || '').slice(0, 4)
  if (has('desc')) out.desc = String(e.desc || '').slice(0, 60)
  if (!partial && !out.icon) out.icon = '🎁'
  if (!partial && !out.desc) out.desc = ''
  return { data: out }
}
