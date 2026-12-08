// 云函数侧同一份常量（云函数不能 import 小程序目录，故独立复制）
// 数值必须与 miniprogram/utils/config.js 保持一致

exports.CATEGORIES = {
  textile: { name: '废旧纺织品', factor: 3.0 },
  recycle: { name: '可回收物', factor: 1.6 },
  book: { name: '废旧书籍纸张', factor: 1.0 },
  ewaste: { name: '废旧电子产品', factor: 5.0 }
}

exports.POINT_TO_YUAN = 0.01

exports.LIMITS = {
  MAX_SINGLE_KG: 20,
  MAX_SINGLE_POINTS: 2000,
  MAX_DAY_POINTS: 3000,
  MAX_MONTH_POINTS: 8000
}

exports.DIFFICULTY = { NEAR: 1.0, FAR: 1.3 }

exports.calcPoints = function (cat, kg, diff) {
  const item = exports.CATEGORIES[cat]
  if (!item) throw new Error('未知品类：' + cat)
  if (!(kg > 0)) throw new Error('重量必须大于 0')
  const co2 = item.factor * kg
  let pts = Math.floor((co2 * 100 * (diff || 1)) / 10) * 10
  if (pts > exports.LIMITS.MAX_SINGLE_POINTS) pts = exports.LIMITS.MAX_SINGLE_POINTS
  return { co2: Math.round(co2 * 100) / 100, pts }
}
