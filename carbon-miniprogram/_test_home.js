// 首页逻辑回归：在 node 里架空 wx / Page / getApp，真跑 Mock 链路
// 运行：node _test_home.js
let pass = 0, fail = 0
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  → ' + JSON.stringify(extra) : '')) }
}

// ---- 桩：小程序运行时 ----
global.getApp = () => ({ globalData: { useMock: true } })
global.wx = {
  _toasts: [], _navs: [],
  showToast(o) { this._toasts.push(o.title) },
  switchTab(o) { this._navs.push('tab:' + o.url) },
  navigateTo(o) { this._navs.push('nav:' + o.url); if (o.fail) o.fail() },
  openSetting() {},
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32 }),
  getWindowInfo: () => ({ statusBarHeight: 20 })
}
let cfg = null
global.Page = c => { cfg = c }
// 支持 'a.b' 路径的 setData
function mkSetData(data) {
  return (patch, cb) => {
    Object.keys(patch).forEach(k => {
      const parts = k.split('.')
      let o = data
      for (let i = 0; i < parts.length - 1; i++) { if (!o[parts[i]]) o[parts[i]] = {}; o = o[parts[i]] }
      o[parts[parts.length - 1]] = patch[k]
    })
    if (cb) cb()
  }
}

const api = require('./miniprogram/utils/api.js')
const home = require('./miniprogram/pages/index/index.js')

;(async () => {
  console.log('\n[1] getHome · 接口字段齐全')
  const r = await api.getHome()
  t('ok', r.ok === true)
  ;['user', 'account', 'actions', 'steps', 'travel', 'rank', 'feed', 'exchangeRate'].forEach(k =>
    t('含字段 ' + k, r[k] !== undefined, r[k]))
  t('account.balance = 1480', r.account.balance === 1480, r.account)
  t('account.co2Total = 24.7', r.account.co2Total === 24.7)
  t('account.weekRank = 4', r.account.weekRank === 4, r.account)
  t('actions 两个模块', r.actions.length === 2 && r.actions[0].key === 'waste' && r.actions[1].key === 'recycle')
  t('steps.goal = 8000', r.steps.goal === 8000 && r.steps.synced === false)
  t('rank.list = 4 人', r.rank.list.length === 4 && r.rank.list[0].rank === 1)
  t('feed 来自流水', r.feed.length === 5 && r.feed[0].type === 'out')

  console.log('\n[2] compose · 视图模型')
  const v = home.compose(r)
  t('balanceText 千分位 1,480', v.account.balanceText === '1,480', v.account)
  t('yuan = 14.80', v.account.yuan === '14.80')
  t('actions 带布局字段 + url', v.actions[1].url === '/pages/recycle/recycle' && v.actions[1].tab === true && v.actions[1].done === false)
  t('doneCount = 0', v.doneCount === 0)
  t('steps.percent = 67', v.steps.percent === 67, v.steps)
  t('steps.todayText = 5,320', v.steps.todayText === '5,320')
  t('avatarText 取首字', v.user.avatarText === '林' && v.user.greeting.length > 0)
  t('feed 截 4 条', v.feed.length === 4)
  t('兑换率 1000/2480 = 40% → 波动 / 橙', v.exchangeRate === 40 && v.rateText === '波动' && v.rateColor === '#EF9F27', v.exchangeRate)
  const okRate = home.compose(Object.assign({}, r, { exchangeRate: 70 }))
  t('兑换率 70% → 健康 / 绿', okRate.rateText === '健康' && okRate.rateColor === '#16a34a')

  const low = home.compose(Object.assign({}, r, { exchangeRate: 10, account: Object.assign({}, r.account, { weekRank: 0 }) }))
  t('兑换率 10% → 偏低 / 红', low.rateText === '偏低' && low.rateColor === '#E24B4A')
  const high = home.compose(Object.assign({}, r, { exchangeRate: 95 }))
  t('兑换率 95% → 波动 / 橙', high.rateText === '波动' && high.rateColor === '#EF9F27')
  t('weekRank 0 保留为 0（视图显示未上榜）', low.account.weekRank === 0)
  const done = home.compose(Object.assign({}, r, { actions: [{ key: 'waste', done: true }, { key: 'recycle', done: true }] }))
  t('两个都完成 → doneCount = 2', done.doneCount === 2 && done.actions.every(a => a.done))
  t('fmtNum 大数', home.fmtNum(1234567) === '1,234,567')

  console.log('\n[3] syncSteps · 结算幂等')
  const s1 = await api.syncSteps()
  t('首次 ok，+60，6320 步', s1.ok && s1.pts === 60 && s1.today === 6320, s1)
  const s2 = await api.syncSteps()
  t('二次 already = true，不重复发', s2.ok && s2.already === true, s2)
  const r2 = await api.getHome()
  t('余额 1480 → 1540', r2.account.balance === 1540, r2.account)
  t('steps.synced = true', r2.steps.synced === true && r2.steps.today === 6320)
  t('todayPts 含步数 +60', r2.account.todayPts === 60, r2.account)
  t('feed 首条为步数记录', r2.feed[0].title.indexOf('步数同步') === 0)

  console.log('\n[4] Page · 生命周期与事件')
  cfg.data = JSON.parse(JSON.stringify(cfg.data))
  cfg.setData = mkSetData(cfg.data)
  cfg.onLoad()
  t('onLoad 算出 statusBarHeight / navHeight', cfg.data.statusBarHeight === 20 && cfg.data.navHeight === 40, cfg.data.navHeight)
  await cfg.loadData()
  t('loadData 后 loading=false', cfg.data.loading === false)
  t('loadData 后余额文案', cfg.data.account.balanceText === '1,540' && cfg.data.account.yuan === '15.40', cfg.data.account)
  t('loadData 后步数已同步', cfg.data.steps.synced === true && cfg.data.steps.percent === 79, cfg.data.steps)
  await cfg.syncSteps()
  t('已同步再点 → 不重复加分（仍 1,540）', cfg.data.account.balance === 1540)
  cfg.switchRankTab({ currentTarget: { dataset: { tab: 'feed' } } })
  t('切换到我的动态', cfg.data.rankTab === 'feed')
  cfg.onAction({ currentTarget: { dataset: { url: '/pages/recycle/recycle', tab: true, name: '旧物回收' } } })
  t('回收 → switchTab', wx._navs.indexOf('tab:/pages/recycle/recycle') >= 0)
  cfg.onAction({ currentTarget: { dataset: { url: '/pages/checkin/checkin?type=waste', tab: false, name: '垃圾分类' } } })
  t('垃圾分类 → 预留页提示', wx._toasts.some(x => x.indexOf('垃圾分类') >= 0 && x.indexOf('预留') >= 0), wx._toasts)
  cfg.goTravel(); cfg.goRank(); cfg.goMessage()
  t('三个预留入口均提示', wx._toasts.filter(x => x.indexOf('预留') >= 0).length >= 4)

  console.log('\nRESULT: ' + pass + ' PASS, ' + fail + ' FAIL')
  process.exit(fail ? 1 : 0)
})()
