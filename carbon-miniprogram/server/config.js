// 积分规则常量 —— 与小程序端 miniprogram/utils/config.js、cloudfunctions/_shared/config.js 同口径
// 三处必须一致。改规则时三处一起改。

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

// 步数：每 1000 步 10 积分，8000 步封顶
exports.STEP_GOAL = 8000
exports.STEP_PTS_PER_1000 = 10
exports.STEP_MAX_PTS = 80

exports.calcPoints = function (cat, kg, diff) {
  const item = exports.CATEGORIES[cat]
  if (!item) throw new Error('未知品类：' + cat)
  if (!(kg > 0)) throw new Error('重量必须大于 0')
  const co2 = item.factor * kg
  let pts = Math.floor((co2 * 100 * (diff || 1)) / 10) * 10
  if (pts > exports.LIMITS.MAX_SINGLE_POINTS) pts = exports.LIMITS.MAX_SINGLE_POINTS
  return { co2: Math.round(co2 * 100) / 100, pts }
}
