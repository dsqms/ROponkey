const api = require('../../utils/api.js')

Page({
  data: {
    tab: 'ledger',
    balance: 0,
    totalIn: 0,
    totalOut: 0,
    co2: 0,
    ledger: [],
    orders: [],
    loading: true,

    // 用户资料（users 表）
    nickname: '',
    avatarUrl: '',
    nicknameInput: '',
    openid: '',
    savingProfile: false
  },

  onShow() {
    this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    const r = await api.getProfile()
    if (!r.ok) {
      this.setData({ loading: false })
      wx.showToast({ title: r.msg || '加载失败', icon: 'none' })
      return
    }
    const u = r.user || {}
    this.setData({
      loading: false,
      balance: r.balance,
      totalIn: r.totalIn,
      totalOut: r.totalOut,
      co2: r.co2,
      ledger: r.ledger || [],
      orders: r.orders || [],
      nickname: u.nickname || '',
      avatarUrl: u.avatarUrl || '',
      nicknameInput: u.nickname || '',
      openid: r.openid || ''
    })
  },

  // ---------- 用户资料 ----------
  onNickInput(e) {
    this.setData({ nicknameInput: e.detail.value })
  },

  // 微信「头像昵称填写能力」：选完头像先上传到后端，拿到 URL 再显示
  async onChooseAvatar(e) {
    const path = e.detail.avatarUrl
    if (!path) return
    this.setData({ avatarUrl: path })   // 先显示本地临时图
    const r = await api.uploadAvatar(path)
    if (r.ok) this.setData({ avatarUrl: r.url })
    else wx.showToast({ title: r.msg || '头像上传失败', icon: 'none' })
  },

  async saveProfile() {
    if (this.data.savingProfile) return
    const nick = String(this.data.nicknameInput || '').trim()
    if (!nick) return wx.showToast({ title: '昵称不能为空', icon: 'none' })
    this.setData({ savingProfile: true })
    const r = await api.updateProfile({ nickname: nick, avatarUrl: this.data.avatarUrl })
    this.setData({ savingProfile: false })
    if (!r.ok) return wx.showToast({ title: r.msg || '保存失败', icon: 'none' })
    const u = r.user || {}
    this.setData({ nickname: u.nickname || nick, avatarUrl: u.avatarUrl || this.data.avatarUrl, nicknameInput: u.nickname || nick })
    wx.showToast({ title: '已保存', icon: 'success' })
  },

  copyOpenid() {
    if (!this.data.openid) return
    wx.setClipboardData({ data: this.data.openid, success: () => wx.showToast({ title: '已复制 openid', icon: 'none' }) })
  },

  // ---------- 流水 / 兑换码 ----------
  switchTab(e) {
    this.setData({ tab: e.currentTarget.dataset.tab })
  },

  copyCode(e) {
    const code = e.currentTarget.dataset.code
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '已复制兑换码', icon: 'success' })
    })
  },

  goStation() {
    wx.navigateTo({ url: '/pages/station/station' })
  }
})
