const api = require('../../utils/api.js')

Page({
  data: {
    balance: 0,
    goods: [],
    loading: true,
    redeeming: false
  },

  onShow() {
    this.load()
  },

  async load() {
    const [p, g] = await Promise.all([api.getProfile(), api.listGoods()])
    this.setData({
      loading: false,
      balance: p.ok ? p.balance : 0,
      goods: g.ok ? g.list : []
    })
  },

  async onRedeem(e) {
    if (this.data.redeeming) return
    const id = e.currentTarget.dataset.id
    const item = this.data.goods.find(x => x.id === id)
    if (!item) return

    if (this.data.balance < item.points) {
      wx.showToast({ title: '积分不足，还差 ' + (item.points - this.data.balance), icon: 'none' })
      return
    }
    if (item.stock <= 0) {
      wx.showToast({ title: '已售罄', icon: 'none' })
      return
    }

    wx.showModal({
      title: '确认兑换',
      content: '将消耗 ' + item.points + ' 积分兑换「' + item.name + '」',
      confirmText: '确认',
      confirmColor: '#16a34a',
      success: async res => {
        if (!res.confirm) return
        this.setData({ redeeming: true })
        const r = await api.redeem({ goodsId: id })
        this.setData({ redeeming: false })

        if (!r.ok) {
          wx.showToast({ title: r.msg, icon: 'none' })
          return
        }
        this.load()
        wx.showModal({
          title: '兑换成功',
          content: '兑换码：' + r.code + '\n\n请到「我的 - 兑换码」出示给商户核销。',
          showCancel: false,
          confirmText: '知道了',
          confirmColor: '#16a34a'
        })
      }
    })
  }
})
