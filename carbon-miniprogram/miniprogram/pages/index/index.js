/*
 * 碳迹 · 首页
 * ---------------------------------------------------------------
 * 模块接口一览（数据全部来自云函数 getHome，一次拉取；写操作各走各的云函数）
 *
 *  ① 数据看板   account{ balance co2Total todayPts weekRank }
 *  ② 快捷打卡   actions[] { key name icon desc done url tab }   → 跳转各打卡页
 *  ③ 步数同步   steps{ today goal percent synced }               → syncSteps 云函数
 *  ④ 绿色出行   travel{ kmToday co2Today trips }                → /pages/travel/travel（预留）
 *  ⑤ 环保动态   rank{ period list[] } / feed[]                  → /pages/rank/rank（预留）
 *  顶部身份栏   user{ nickname unread }                          → /pages/message/message（预留）
 * ---------------------------------------------------------------
 */

const api = require('../../utils/api.js')

// ② 快捷打卡：布局写死、状态来自接口（actions[].done）
const ACTIONS = [
  { key: 'waste', name: '垃圾分类', icon: '🗑️', desc: '拍照打卡 · 正确投放', url: '/pages/checkin/checkin?type=waste', tab: false },
  { key: 'recycle', name: '旧物回收', icon: '♻️', desc: '称重提交 · 回收点核验', url: '/pages/recycle/recycle', tab: true }
]

const RESERVED_PAGES = {
  '/pages/checkin/checkin?type=waste': '垃圾分类打卡',
  '/pages/travel/travel': '绿色出行记录',
  '/pages/rank/rank': '完整排行榜',
  '/pages/message/message': '消息中心'
}

function fmtNum(n) {
  return String(n || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function greeting() {
  const h = new Date().getHours()
  if (h < 6) return '夜深了'
  if (h < 11) return '早上好'
  if (h < 14) return '中午好'
  if (h < 18) return '下午好'
  return '晚上好'
}

// ---- 微信运动授权链：未决定 → 申请；已拒绝 → 引导去设置页 ----
function ensureWRunAuth() {
  return new Promise(resolve => {
    wx.getSetting({
      success: s => {
        const st = s.authSetting || {}
        if (st['scope.werun'] === true) return resolve(true)
        if (st['scope.werun'] === false) {
          wx.showModal({
            title: '需要微信运动授权',
            content: '步数只用于计算碳积分，不会用于其他用途。请在设置中开启「微信运动」。',
            confirmText: '去设置',
            success: res => { wx.openSetting(); resolve(false) }
          })
          return
        }
        wx.authorize({
          scope: 'scope.werun',
          success: () => resolve(true),
          fail: () => { wx.showToast({ title: '未授权微信运动', icon: 'none' }); resolve(false) }
        })
      },
      fail: () => resolve(false)
    })
  })
}

function getWeRun() {
  return new Promise((resolve, reject) => {
    wx.getWeRunData({ success: resolve, fail: reject })
  })
}

// 开发模式：模拟器 / 未配密钥时拿不到明文步数，弹框手输
function askDevSteps() {
  return new Promise(resolve => {
    wx.showModal({
      title: '模拟今日步数',
      editable: true,
      placeholderText: '输入 0~50000 的步数（开发模式，正式环境自动读取微信运动）',
      confirmText: '同步',
      success: res => {
        if (!res.confirm) return resolve(null)
        const n = Math.max(0, Math.min(50000, Math.floor(Number(res.content) || 0)))
        resolve(n)
      },
      fail: () => resolve(null)
    })
  })
}

// 把接口返回整理成视图模型（纯函数，便于单测与复用）
function compose(r) {
  const acc = Object.assign({ balance: 0, co2Total: 0, todayPts: 0, weekRank: 0 }, r.account || {})
  const rate = r.exchangeRate || 0
  let rateColor = '#16a34a'
  let rateText = '健康'
  if (rate < 30) { rateColor = '#E24B4A'; rateText = '偏低' }
  else if (rate < 60 || rate > 90) { rateColor = '#EF9F27'; rateText = '波动' }

  const done = {}
  ;(r.actions || []).forEach(a => { done[a.key] = !!a.done })

  const steps = Object.assign({ today: 0, goal: 8000, synced: false }, r.steps || {})
  const user = Object.assign({ nickname: '同学', unread: 0 }, r.user || {})

  return {
    loading: false,
    user: Object.assign({}, user, { greeting: greeting(), avatarText: (user.nickname || '同学').slice(0, 1) }),
    account: {
      balance: acc.balance,
      balanceText: fmtNum(acc.balance),
      yuan: (acc.balance / 100).toFixed(2),
      co2Total: acc.co2Total,
      todayPts: acc.todayPts,
      weekRank: acc.weekRank
    },
    actions: ACTIONS.map(a => Object.assign({}, a, { done: !!done[a.key] })),
    doneCount: ACTIONS.filter(a => done[a.key]).length,
    steps: {
      today: steps.today,
      todayText: fmtNum(steps.today),
      goal: steps.goal,
      percent: Math.min(100, Math.round((steps.today / steps.goal) * 100)),
      synced: !!steps.synced
    },
    travel: Object.assign({ kmToday: 0, co2Today: 0, trips: 0 }, r.travel || {}),
    rank: Object.assign({ period: '本周', list: [] }, r.rank || {}),
    feed: (r.feed || []).slice(0, 4),
    exchangeRate: rate,
    rateColor,
    rateText
  }
}

Page({
  data: {
    statusBarHeight: 20,
    navHeight: 44,
    loading: true,
    isMock: false,
    rankTab: 'rank',          // 环保动态卡片的分栏：rank 排行榜 / feed 我的动态
    syncing: false,

    user: { nickname: '同学', greeting: '你好', avatarText: '同', unread: 0 },
    account: { balance: 0, balanceText: '0', yuan: '0.00', co2Total: 0, todayPts: 0, weekRank: 0 },
    actions: ACTIONS.map(a => Object.assign({}, a, { done: false })),
    doneCount: 0,
    steps: { today: 0, todayText: '0', goal: 8000, percent: 0, synced: false },
    travel: { kmToday: 0, co2Today: 0, trips: 0 },
    rank: { period: '本周', list: [] },
    feed: [],
    exchangeRate: 0,
    rateColor: '#16a34a',
    rateText: '健康'
  },

  onLoad() {
    // 自定义导航：算出状态栏高度与胶囊所在行的高度，标题才能和胶囊对齐
    const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
    const cap = wx.getMenuButtonBoundingClientRect()
    const statusBarHeight = win.statusBarHeight || 20
    const navHeight = cap && cap.height
      ? (cap.top - statusBarHeight) * 2 + cap.height
      : 44
    this.setData({ statusBarHeight, navHeight, isMock: api.isMock() })
  },

  onShow() {
    this.loadData()
  },

  onPullDownRefresh() {
    this.loadData().then(() => wx.stopPullDownRefresh())
  },

  async loadData() {
    const r = await api.getHome()
    if (!r.ok) {
      wx.showToast({ title: r.msg || '加载失败', icon: 'none' })
      this.setData({ loading: false })
      return
    }
    // 后端降级成演示模式后，isMock 会变 true —— 同步一次，让顶部提示条自动出现
    const view = compose(r)
    view.isMock = api.isMock()
    this.setData(view)
  },

  // ---------- ② 快捷打卡 ----------
  onAction(e) {
    const { url, tab, name } = e.currentTarget.dataset
    if (tab) {
      wx.switchTab({ url })
      return
    }
    wx.navigateTo({
      url,
      fail: () => wx.showToast({ title: '「' + name + '」模块接口已预留，页面待开发', icon: 'none' })
    })
  },

  // ---------- ③ 步数同步 ----------
  async syncSteps() {
    if (this.data.steps.synced || this.data.syncing) return
    this.setData({ syncing: true })

    let payload = {}
    if (!api.isMock()) {
      if (api.serverIsDev()) {
        // 开发模式：后端没配微信密钥，解不开微信运动密文 → 手输步数模拟当天数据
        const n = await askDevSteps()
        if (n === null) { this.setData({ syncing: false }); return }
        payload.devSteps = n
      } else {
        // 正式模式：先确认「微信运动」授权，再取密文交后端解密结算
        const ok = await ensureWRunAuth()
        if (!ok) { this.setData({ syncing: false }); return }
        try {
          const d = await getWeRun()
          payload = { encryptedData: d.encryptedData, iv: d.iv }
        } catch (e) {
          this.setData({ syncing: false })
          wx.showToast({ title: '读取微信运动失败', icon: 'none' })
          return
        }
      }
    }

    const r = await api.syncSteps(payload)
    this.setData({ syncing: false })

    if (!r.ok) {
      if (r.noAuth) {
        wx.showModal({
          title: '需要微信运动授权',
          content: '步数只用于计算碳积分，不会用于其他用途。',
          confirmText: '去授权',
          success: res => { if (res.confirm) wx.openSetting() }
        })
      } else {
        wx.showToast({ title: r.msg || '同步失败', icon: 'none' })
      }
      return
    }

    const goal = r.goal || this.data.steps.goal
    this.setData({
      steps: {
        today: r.today,
        todayText: fmtNum(r.today),
        goal,
        percent: r.percent != null ? r.percent : Math.min(100, Math.round((r.today / goal) * 100)),
        synced: true
      },
      'account.balance': this.data.account.balance + (r.already ? 0 : (r.pts || 0)),
      'account.balanceText': fmtNum(this.data.account.balance + (r.already ? 0 : (r.pts || 0))),
      'account.yuan': ((this.data.account.balance + (r.already ? 0 : (r.pts || 0))) / 100).toFixed(2)
    })
    wx.showToast({ title: r.msg || '同步成功', icon: 'none' })
    this.loadData()   // 重新拉一次，让看板与动态保持一致
  },

  // ---------- ④ 绿色出行 ----------
  goTravel() {
    wx.navigateTo({
      url: '/pages/travel/travel',
      fail: () => this.reservedToast('/pages/travel/travel')
    })
  },

  // ---------- ⑤ 环保动态 ----------
  switchRankTab(e) {
    this.setData({ rankTab: e.currentTarget.dataset.tab })
  },

  goRank() {
    wx.navigateTo({
      url: '/pages/rank/rank',
      fail: () => this.reservedToast('/pages/rank/rank')
    })
  },

  goExchange() {
    wx.switchTab({ url: '/pages/exchange/exchange' })
  },

  // ---------- 顶部身份栏 ----------
  goMessage() {
    wx.navigateTo({
      url: '/pages/message/message',
      fail: () => this.reservedToast('/pages/message/message')
    })
  },

  goMine() {
    wx.switchTab({ url: '/pages/mine/mine' })
  },

  reservedToast(url) {
    wx.showToast({ title: '「' + (RESERVED_PAGES[url] || '该') + '」模块接口已预留', icon: 'none' })
  }
})

module.exports = { compose, fmtNum, greeting }
