// 碳迹 · 小程序入口
//
// 后端通道在 globalData 里切换：
//   useMock: true    → 内存 Mock，不联任何后端（答辩演示 / 纯看 UI）
//   backend: 'http'  → 自建 Node 后端 + MySQL（E:\tanji-server），当前默认
//   backend: 'cloud' → 微信云开发（cloudfunctions/ 目录，备选方案）
App({
  globalData: {
    useMock: false,
    backend: 'http',
    // 演示模式：后端不可达时自动置 true，页面据此显示「数据存本机」提示
    demoMode: false,

    // 开发者工具模拟器用这个（本机）
    baseUrl: 'http://127.0.0.1:3000',
    // 真机预览用这个：电脑的局域网 IP，手机须与电脑同一 Wi-Fi。IP 变了就改这里
    baseUrlPhone: 'http://10.183.165.82:3000',

    // 云开发备选
    env: 'tanji-dev'
  },

  onLaunch() {
    if (this.globalData.useMock) {
      console.warn('[碳迹] 当前为 Mock 模式，数据不落库')
      return
    }
    if (this.globalData.backend === 'cloud') {
      if (!wx.cloud) {
        console.error('请使用 2.2.3 以上基础库以使用云能力')
        this.globalData.useMock = true
        return
      }
      wx.cloud.init({ env: this.globalData.env, traceUser: true })
    }
    // HTTP 通道：进入即静默登录，页面首次请求就不用等
    if (this.globalData.backend === 'http') this.silentLogin()
  },

  silentLogin() {
    const g = this.globalData
    let base = g.baseUrl
    try {
      if (wx.getSystemInfoSync().platform !== 'devtools') base = g.baseUrlPhone || g.baseUrl
    } catch (e) { /* ignore */ }

    let deviceId = wx.getStorageSync('tanji_device')
    if (!deviceId) {
      deviceId = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
      wx.setStorageSync('tanji_device', deviceId)
    }
    wx.login({
      success: r => {
        wx.request({
          url: base + '/api/login', method: 'POST',
          data: { code: r.code, deviceId },
          success: res => {
            if (res.data && res.data.ok && res.data.token) {
              wx.setStorageSync('tanji_token', res.data.token)
              wx.setStorageSync('tanji_isdev', !!res.data.isDev)
            } else {
              console.warn('[碳迹] 登录失败：', res.data && res.data.msg)
            }
          },
          fail: () => {
            console.warn('[碳迹] 连不上后端 ' + base + '，切到演示模式（数据只存本机）')
            // 体验版真机校验合法域名，本地 http 后端必然连不通；降级保证页面照常可用
            if (!g.demoMode) {
              g.demoMode = true
              g.useMock = true
              wx.showToast({ title: '演示模式 · 数据存本机', icon: 'none', duration: 2600 })
            }
          }
        })
      }
    })
  }
})
