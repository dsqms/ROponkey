// 碳迹 · 共享常量
// 前端与云函数共用同一份数值，改这里即可全局生效。
// 唯一约束：单笔积分上限 < 单日上限 < 单月上限

// 碳因子表：单位 kgCO2e / kg，来源见《碳迹-校园试点方案》第二章
export const CATEGORIES = {
  textile: { name: '废旧纺织品', factor: 3.0, icon: '👕' },
  recycle: { name: '可回收物', factor: 1.6, icon: '♻️' },
  book: { name: '废旧书籍纸张', factor: 1.0, icon: '📚' },
  ewaste: { name: '废旧电子产品', factor: 5.0, icon: '🔌' }
}

// 积分换算：1 积分 ≈ 0.01 元
export const POINT_TO_YUAN = 0.01

// 风控闸门
export const LIMITS = {
  MAX_SINGLE_KG: 20,        // 单笔最多计 20kg
  MAX_SINGLE_POINTS: 2000,  // 单笔最多发 2000 积分
  MAX_DAY_POINTS: 3000,     // 单日最多入账
  MAX_MONTH_POINTS: 8000    // 单月最多入账
}

// 难度权重
export const DIFFICULTY = {
  NEAR: 1.0,   // 就近投放
  FAR: 1.3     // 需搬运到回收点
}

/**
 * 计算积分与减排量。
 * @param {string} cat  品类 key
 * @param {number} kg   实称重量
 * @param {number} diff 难度权重
 * @returns {{co2:number, pts:number}}
 */
export function calcPoints(cat, kg, diff) {
  const item = CATEGORIES[cat]
  if (!item) throw new Error('未知品类：' + cat)
  if (!(kg > 0)) throw new Error('重量必须大于 0')

  const co2 = item.factor * kg
  // 每 10 积分取整，便于用户阅读
  let pts = Math.floor((co2 * 100 * (diff || 1)) / 10) * 10
  if (pts > LIMITS.MAX_SINGLE_POINTS) pts = LIMITS.MAX_SINGLE_POINTS
  return { co2: Math.round(co2 * 100) / 100, pts }
}
