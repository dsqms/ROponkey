// 云函数：initGoods —— 首次部署时写入商品/券种子数据
// 用法：云开发控制台手动调用一次，或在开发者工具里右键「云函数测试」

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const GOODS = [
  {
    name: '食堂窗口抵现 5 元',
    type: '抵现',
    points: 500,
    stock: 20,
    icon: '🍚',
    desc: '一食堂 3 号窗口 · 单次最多抵 10 元'
  },
  {
    name: '校园超市 10 元券',
    type: '券',
    points: 1000,
    stock: 10,
    icon: '🛒',
    desc: 'XX 超市收银台 · 全场通用'
  },
  {
    name: '二手教材《数据结构》',
    type: '实物',
    points: 300,
    stock: 5,
    icon: '📘',
    desc: '平台自营 · 回收点自提'
  },
  {
    name: '二手教材《高等数学》',
    type: '实物',
    points: 800,
    stock: 5,
    icon: '📗',
    desc: '平台自营 · 回收点自提'
  },
  {
    name: '碳迹首批徽章',
    type: '虚拟',
    points: 200,
    stock: 999,
    icon: '🌱',
    desc: '个人主页展示 · 限量供应'
  }
]

const COLLECTIONS = ['accounts', 'points_ledger', 'recycles', 'goods', 'orders', 'users', 'audit_log', 'staff', 'steps_daily']

exports.main = async () => {
  const created = []
  for (const name of COLLECTIONS) {
    try {
      await db.createCollection(name)
      created.push(name)
    } catch (e) {
      // -501001 表示集合已存在，视为正常
    }
  }

  const exist = await db.collection('goods').count()
  if (exist.total > 0) {
    return { ok: true, msg: '商品已存在，跳过写入', created, goodsCount: exist.total }
  }

  for (const g of GOODS) {
    await db.collection('goods').add({
      data: Object.assign({}, g, { offline: false, createdAt: db.serverDate() })
    })
  }

  return { ok: true, msg: '初始化完成', created, goodsCount: GOODS.length }
}
