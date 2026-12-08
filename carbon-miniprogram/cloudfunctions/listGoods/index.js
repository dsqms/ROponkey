// 云函数：listGoods —— 商品与券列表

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async () => {
  const r = await db.collection('goods')
    .where({ offline: false })
    .orderBy('points', 'asc')
    .limit(50)
    .get()

  return {
    ok: true,
    list: r.data.map(x => ({
      id: x._id,
      name: x.name,
      type: x.type,
      points: x.points,
      stock: x.stock,
      desc: x.desc || '',
      icon: x.icon || '🎁'
    }))
  }
}
