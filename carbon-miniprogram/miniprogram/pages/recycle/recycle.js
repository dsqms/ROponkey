const api = require('../../utils/api.js')
const cfg = require('../../utils/config.js')

Page({
  data: {
    cats: [],
    catIndex: 0,
    kg: '3',
    diff: 1,
    photo: '',
    uploading: false,
    submitting: false,
    previewCo2: '0',
    previewPts: '0',
    recycles: [],
    result: null
  },

  onLoad() {
    const cats = Object.keys(cfg.CATEGORIES).map(k => ({
      key: k,
      name: cfg.CATEGORIES[k].name,
      factor: cfg.CATEGORIES[k].factor,
      icon: cfg.CATEGORIES[k].icon
    }))
    this.setData({ cats })
    this.recalc()
  },

  onShow() {
    this.loadRecycles()
  },

  async loadRecycles() {
    const r = await api.getProfile()
    if (r.ok) this.setData({ recycles: (r.recycles || []).slice(0, 5) })
  },

  // ---------- 选品类 ----------
  onCatChange(e) {
    this.setData({ catIndex: Number(e.detail.value) })
    this.recalc()
  },

  // ---------- 重量 ----------
  onKgInput(e) {
    this.setData({ kg: e.detail.value })
    this.recalc()
  },

  // ---------- 难度 ----------
  onDiffTap(e) {
    this.setData({ diff: Number(e.currentTarget.dataset.d) })
    this.recalc()
  },

  recalc() {
    const cat = this.data.cats[this.data.catIndex]
    const kg = Number(this.data.kg)
    if (!cat || !(kg > 0)) {
      this.setData({ previewCo2: '0', previewPts: '0' })
      return
    }
    const c = cfg.calcPoints(cat.key, kg, this.data.diff)
    this.setData({
      previewCo2: c.co2.toFixed(2),
      previewPts: c.pts
    })
  },

  // ---------- 拍照 / 上传 ----------
  choosePhoto() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: res => {
        const path = res.tempFiles[0].tempFilePath
        this.uploadPhoto(path)
      }
    })
  },

  async uploadPhoto(tempPath) {
    // 演示模式下不真上传，直接使用本地临时路径预览
    if (api.isMock()) {
      this.setData({ photo: tempPath })
      wx.showToast({ title: '照片已就绪（演示）', icon: 'none' })
      return
    }

    this.setData({ uploading: true })
    try {
      const cloudPath = 'recycle/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.jpg'
      const up = await wx.cloud.uploadFile({ cloudPath, filePath: tempPath })
      this.setData({ photo: up.fileID, uploading: false })
      wx.showToast({ title: '上传成功', icon: 'success' })
    } catch (e) {
      console.error('upload failed', e)
      this.setData({ uploading: false })
      wx.showToast({ title: '上传失败，请重试', icon: 'none' })
    }
  },

  previewPhoto() {
    if (!this.data.photo) return
    wx.previewImage({ urls: [this.data.photo] })
  },

  // ---------- 提交 ----------
  async onSubmit() {
    if (this.data.submitting) return

    const cat = this.data.cats[this.data.catIndex]
    const kg = Number(this.data.kg)

    if (!this.data.photo) {
      wx.showToast({ title: '请先拍摄物品照片', icon: 'none' })
      return
    }
    if (!(kg > 0)) {
      wx.showToast({ title: '请填写正确的重量', icon: 'none' })
      return
    }
    if (kg > cfg.LIMITS.MAX_SINGLE_KG) {
      wx.showToast({ title: '单笔最多计 20kg', icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    const r = await api.submitRecycle({
      cat: cat.key,
      kg,
      diff: this.data.diff,
      photo: this.data.photo
    })
    this.setData({ submitting: false })

    if (!r.ok) {
      wx.showToast({ title: r.msg, icon: 'none' })
      return
    }

    this.setData({ result: r, photo: '' })
    this.loadRecycles()

    wx.showModal({
      title: '提交成功',
      content: r.msg + '\n\n请把物品送到 3 号楼一层回收点，志愿者现场称重后积分即到账。',
      showCancel: false,
      confirmText: '知道了',
      confirmColor: '#16a34a'
    })
  },

  closeResult() {
    this.setData({ result: null })
  }
})
