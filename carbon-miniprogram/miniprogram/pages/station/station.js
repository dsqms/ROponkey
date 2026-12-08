const api = require('../../utils/api.js')

Page({
  data: {
    tab: 'verify',
    // 回收核验
    rcCode: '',
    rcKg: '',
    rcBusy: false,
    rcResult: null,
    // 兑换核销
    vCode: '',
    vBusy: false,
    vResult: null,
    // 人工审核
    auditList: [],
    auditBusy: false,
    // KPI
    kpi: null,
    // 商品管理
    goodsList: [],
    goodsTypes: ['抵现', '券', '实物', '虚拟'],
    newGoods: { name: '', typeIndex: 0, points: '', stock: '', icon: '', desc: '' }
  },

  onShow() {
    this.loadKpi()
    this.loadAuditList()
    this.loadGoods()
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.tab
    this.setData({ tab })
    if (tab === 'audit') this.loadAuditList()
    if (tab === 'goods') this.loadGoods()
  },

  // ---------- 商品管理（goods 表） ----------
  async loadGoods() {
    const r = await api.manageGoods({ action: 'list' })
    this.setData({ goodsList: r.ok ? (r.list || []) : [], goodsDenied: r.ok ? false : (r.msg || '') })
  },

  onGoodsField(e) {
    const { id, field } = e.currentTarget.dataset
    const list = this.data.goodsList.map(g => {
      if (String(g.id) !== String(id)) return g
      const o = Object.assign({}, g)
      o[field] = e.detail.value
      return o
    })
    this.setData({ goodsList: list })
  },

  async saveGoods(e) {
    const id = e.currentTarget.dataset.id
    const g = this.data.goodsList.find(x => String(x.id) === String(id))
    if (!g) return
    const r = await api.manageGoods({ action: 'update', id: g.id, points: Number(g.points), stock: Number(g.stock) })
    wx.showToast({ title: r.ok ? '已保存' : (r.msg || '保存失败'), icon: r.ok ? 'success' : 'none' })
    if (r.ok) this.loadGoods()
  },

  toggleOffline(e) {
    const id = e.currentTarget.dataset.id
    const g = this.data.goodsList.find(x => String(x.id) === String(id))
    if (!g) return
    api.manageGoods({ action: 'update', id: g.id, offline: !g.offline }).then(r => {
      wx.showToast({ title: r.ok ? (g.offline ? '已上架' : '已下架') : (r.msg || '操作失败'), icon: r.ok ? 'success' : 'none' })
      if (r.ok) this.loadGoods()
    })
  },

  onNewGoods(e) {
    const field = e.currentTarget.dataset.field
    const o = Object.assign({}, this.data.newGoods)
    o[field] = e.detail.value
    this.setData({ newGoods: o })
  },

  onNewType(e) {
    const o = Object.assign({}, this.data.newGoods, { typeIndex: Number(e.detail.value) })
    this.setData({ newGoods: o })
  },

  async addGoods() {
    const g = this.data.newGoods
    if (!String(g.name || '').trim()) return wx.showToast({ title: '请填写商品名', icon: 'none' })
    const r = await api.manageGoods({
      action: 'add', name: g.name, type: this.data.goodsTypes[g.typeIndex],
      points: Number(g.points), stock: Number(g.stock), icon: g.icon || '🎁', desc: g.desc || ''
    })
    wx.showToast({ title: r.ok ? '已上架' : (r.msg || '上架失败'), icon: r.ok ? 'success' : 'none' })
    if (r.ok) {
      this.setData({ newGoods: { name: '', typeIndex: 0, points: '', stock: '', icon: '', desc: '' } })
      this.loadGoods()
    }
  },

  async loadKpi() {
    const r = await api.getProfile()
    if (!r.ok) return
    const total = (r.totalIn || 0)
    const rate = total > 0 ? Math.round((r.totalOut / total) * 100) : 0
    this.setData({
      kpi: { rate, rateOk: rate >= 60, points: r.balance }
    })
  },

  async loadAuditList() {
    const r = await api.auditRecycle({ action: 'list' })
    this.setData({ auditList: r.ok ? r.list : [] })
  },

  // ---------- 回收核验 ----------
  onRcCode(e) { this.setData({ rcCode: e.detail.value }) },
  onRcKg(e) { this.setData({ rcKg: e.detail.value }) },

  async onVerifyRecycle() {
    if (this.data.rcBusy) return
    const code = String(this.data.rcCode || '').trim()
    const kg = Number(this.data.rcKg)

    if (!code) return wx.showToast({ title: '请输入 6 位单码', icon: 'none' })
    if (!(kg > 0)) return wx.showToast({ title: '请输入实称重量', icon: 'none' })

    this.setData({ rcBusy: true, rcResult: null })
    const r = await api.verifyRecycle({ code, actualKg: kg })
    this.setData({ rcBusy: false, rcResult: r })

    if (r.ok) {
      this.setData({ rcCode: '', rcKg: '' })
      wx.showToast({ title: '核验成功', icon: 'success' })
      this.loadKpi()
    } else {
      wx.showToast({ title: r.msg, icon: 'none' })
    }
  },

  // ---------- 兑换核销 ----------
  onVCode(e) { this.setData({ vCode: e.detail.value }) },

  async onVerifyCode() {
    if (this.data.vBusy) return
    const code = String(this.data.vCode || '').trim().toUpperCase()
    if (!code) return wx.showToast({ title: '请输入兑换码', icon: 'none' })

    this.setData({ vBusy: true, vResult: null })
    const r = await api.verifyCode({ code })
    this.setData({ vBusy: false, vResult: r })

    if (r.ok) {
      this.setData({ vCode: '' })
      wx.showToast({ title: '核销成功', icon: 'success' })
      this.loadKpi()
    } else {
      wx.showToast({ title: r.msg, icon: 'none' })
    }
  },

  // ---------- 人工审核 ----------
  onApprove(e) {
    const item = e.currentTarget.dataset.item
    wx.showModal({
      title: '通过审核',
      content: '按申报重量 ' + item.declaredKg + 'kg 通过，将发放 ' + item.pts + ' 积分。\n确认实物无误？',
      confirmText: '通过',
      confirmColor: '#16a34a',
      success: async res => {
        if (!res.confirm) return
        this.setData({ auditBusy: true })
        const r = await api.auditRecycle({ action: 'approve', id: item.id, kg: item.declaredKg })
        this.setData({ auditBusy: false })
        wx.showToast({ title: r.ok ? r.msg : r.msg, icon: r.ok ? 'success' : 'none' })
        this.loadAuditList()
      }
    })
  },

  onReject(e) {
    const item = e.currentTarget.dataset.item
    wx.showModal({
      title: '驳回该单',
      editable: true,
      placeholderText: '填写驳回原因（如：图片与实物不符）',
      confirmText: '驳回',
      confirmColor: '#A32D2D',
      success: async res => {
        if (!res.confirm) return
        this.setData({ auditBusy: true })
        const r = await api.auditRecycle({ action: 'reject', id: item.id, reason: res.content })
        this.setData({ auditBusy: false })
        wx.showToast({ title: r.msg, icon: r.ok ? 'success' : 'none' })
        this.loadAuditList()
      }
    })
  },

  previewAuditPhoto(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  },

  scanCode(e) {
    const type = e.currentTarget.dataset.type
    wx.scanCode({
      onlyFromCamera: false,
      success: res => {
        if (type === 'recycle') this.setData({ rcCode: res.result })
        else this.setData({ vCode: res.result })
      }
    })
  }
})
