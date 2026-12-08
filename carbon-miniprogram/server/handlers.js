// 业务处理：一个函数对应小程序端 api.js 里的一个操作名
// 所有写操作都在这里完成，小程序端只负责调用；余额、上限、库存一律以数据库事务为准
const crypto = require('crypto')
const C = require('./config')
const { pool } = require('./db')

const IS_DEV = !process.env.WX_APPID || !process.env.WX_SECRET
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const q = (sql, params) => pool.query(sql, params || [])
const one = async (sql, params) => (await q(sql, params))[0][0]
const all = async (sql, params) => (await q(sql, params))[0]

async function tx(fn) {
  const conn = await pool.getConnection()
  await conn.beginTransaction()
  try {
    const r = await fn(conn)
    await conn.commit()
    return r
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

const pad = n => String(n).padStart(2, '0')
function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) }
function dstr(d) { return ymd(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) }
function fmt(s) {
  if (!s) return '—'
  const t = new Date(String(s).replace(' ', 'T'))
  return pad(t.getMonth() + 1) + '-' + pad(t.getDate()) + ' ' + pad(t.getHours()) + ':' + pad(t.getMinutes())
}
const toDate = s => new Date(String(s).replace(' ', 'T'))

function mask(id) {
  const s = String(id || '')
  return s ? '同学 ' + s.slice(-4).toUpperCase() : '同学'
}

function rndCode(len, chars) {
  let s = ''
  for (let i = 0; i < len; i++) s += chars[crypto.randomInt(chars.length)]
  return s
}

// 发分：账户 +余额 +累计入账，并记一条流水（必须在事务 conn 内调用）
async function grantPoints(conn, openid, pts, title, co2, source, extra) {
  await conn.query(
    'INSERT INTO accounts (openid, balance, total_in, co2) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance), total_in = total_in + VALUES(total_in), co2 = co2 + VALUES(co2)',
    [openid, pts, pts, co2 || 0]
  )
  await conn.query(
    'INSERT INTO points_ledger (openid, type, amount, title, co2, source, km) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [openid, 'in', pts, title, co2 || 0, source || '', (extra && extra.km) || 0]
  )
}

async function staffRole(openid) {
  const s = await one('SELECT role FROM staff WHERE openid = ? AND active = 1 LIMIT 1', [openid])
  return s ? (s.role || 'station') : null
}

// 近 N 天入账总额（用于上限校验）
async function sumInSince(openid, since) {
  const r = await one("SELECT COALESCE(SUM(amount),0) AS n FROM points_ledger WHERE openid = ? AND type = 'in' AND created_at >= ?", [openid, dstr(since)])
  return Number(r.n)
}

const handlers = {

  // ================= 登录 =================
  // 有 WX_APPID/WX_SECRET：用 code 换 openid + session_key（真机）
  // 开发模式：openid = dev_设备号（同一台设备每次相同，数据能积累）；并自动给该账号运营权限，方便联调
  async login(event) {
    let openid = '', sessionKey = ''
    if (!IS_DEV) {
      const url = 'https://api.weixin.qq.com/sns/jscode2session?appid=' + process.env.WX_APPID +
        '&secret=' + process.env.WX_SECRET + '&js_code=' + encodeURIComponent(event.code || '') + '&grant_type=authorization_code'
      const res = await fetch(url)
      const j = await res.json()
      if (!j.openid) return { ok: false, msg: '微信登录失败：' + (j.errmsg || '未知错误') }
      openid = j.openid
      sessionKey = j.session_key || ''
    } else {
      const dev = String(event.deviceId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)
      if (!dev) return { ok: false, msg: '缺少设备号' }
      openid = 'dev_' + dev
    }

    await q('INSERT INTO users (openid, role) VALUES (?, ?) ON DUPLICATE KEY UPDATE last_login_at = NOW(3)', [openid, 'student'])
    await q('INSERT INTO accounts (openid) VALUES (?) ON DUPLICATE KEY UPDATE openid = openid', [openid])
    if (IS_DEV) {
      // 开发模式：所有设备号账号自动成为「运营」，可测商品管理与审核。上线前务必填 WX_APPID/WX_SECRET
      await q("INSERT INTO staff (openid, name, role) VALUES (?, ?, 'ops') ON DUPLICATE KEY UPDATE active = 1", [openid, ''])
    }

    const token = crypto.randomBytes(24).toString('hex')
    await q('INSERT INTO sessions (token, openid, session_key) VALUES (?, ?, ?)', [token, openid, sessionKey])
    const u = await one('SELECT nickname, avatar_url FROM users WHERE openid = ?', [openid])

    return {
      ok: true, token, openid, isDev: IS_DEV,
      user: { nickname: u.nickname || '', avatarUrl: u.avatar_url || '' }
    }
  },

  // ================= 头像上传 =================
  // { ext: 'jpg'|'png'|'webp', data: <base64> }，≤ 2MB；文件落到 uploads/，返回可访问 URL
  async uploadAvatar(e, ctx) {
    const fs = require('fs')
    const path = require('path')
    const allow = { jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp' }
    if (!allow[e.ext]) return { ok: false, msg: '仅支持 jpg / png / webp' }
    const buf = Buffer.from(String(e.data || ''), 'base64')
    if (!buf.length || buf.length > 2 * 1024 * 1024) return { ok: false, msg: '图片需小于 2MB' }
    const file = ctx.openid.replace(/[^a-zA-Z0-9_-]/g, '') + '-' + Date.now() + '.' + allow[e.ext]
    const dir = path.join(__dirname, 'uploads')
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file), buf)
    const base = process.env.PUBLIC_BASE || ('http://127.0.0.1:' + (process.env.PORT || 3000))
    return { ok: true, url: base + '/uploads/' + file }
  },

  // ================= 首页聚合（五模块） =================
  async getHome(e, ctx) {
    const openid = ctx.openid
    const now = new Date()
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
    const weekAgo = new Date(now.getTime() - 7 * 86400000)

    const [acc, me, ledger, rank, steps, recycles] = await Promise.all([
      one('SELECT balance, total_in, total_out FROM accounts WHERE openid = ?', [openid]).catch(() => null),
      one('SELECT nickname, avatar_url FROM users WHERE openid = ?', [openid]).catch(() => null),
      all('SELECT type, amount, title, co2, source, km, created_at FROM points_ledger WHERE openid = ? ORDER BY created_at DESC LIMIT 100', [openid]),
      all('SELECT openid, balance FROM accounts ORDER BY balance DESC LIMIT 10'),
      one('SELECT steps, pts FROM steps_daily WHERE openid = ? AND day = ?', [openid, ymd(now)]).catch(() => null),
      all('SELECT status FROM recycles WHERE openid = ? AND created_at >= ? LIMIT 10', [openid, dstr(dayStart)]).catch(() => [])
    ])

    let co2Total = 0, todayPts = 0, weekIn = 0, weekOut = 0, kmToday = 0, co2Today = 0, trips = 0, hasWaste = false
    ledger.forEach(x => {
      const t = toDate(x.created_at)
      if (x.type === 'in') {
        co2Total += Number(x.co2 || 0)
        if (t >= dayStart) todayPts += x.amount
        if (t >= weekAgo) weekIn += x.amount
        if (x.source === 'waste' && t >= dayStart) hasWaste = true
        if (x.source === 'travel' && t >= dayStart) { kmToday += Number(x.km || 0); co2Today += Number(x.co2 || 0); trips++ }
      } else if (t >= weekAgo) {
        weekOut += x.amount
      }
    })

    let weekRank = 0
    rank.forEach((u, i) => { if (u.openid === openid) weekRank = i + 1 })

    const nameMap = {}
    if (rank.length) {
      const us = await all('SELECT openid, nickname FROM users WHERE openid IN (?)', [rank.map(x => x.openid)])
      us.forEach(u => { nameMap[u.openid] = u.nickname })
    }

    return {
      ok: true,
      user: { nickname: (me && me.nickname) || mask(openid), avatarUrl: (me && me.avatar_url) || '', unread: 0 },
      account: {
        balance: acc ? acc.balance : 0,
        co2Total: Math.round(co2Total * 100) / 100,
        todayPts,
        weekRank
      },
      actions: [
        { key: 'waste', done: hasWaste },
        { key: 'recycle', done: recycles.length > 0 }
      ],
      steps: { today: steps ? steps.steps : 0, goal: C.STEP_GOAL, synced: !!steps },
      travel: { kmToday: Math.round(kmToday * 10) / 10, co2Today: Math.round(co2Today * 100) / 100, trips },
      rank: {
        period: '本周',
        list: rank.map((u, i) => ({ rank: i + 1, name: nameMap[u.openid] || mask(u.openid), pts: u.balance || 0 }))
      },
      feed: ledger.slice(0, 5).map(x => ({ type: x.type, amount: x.amount, title: x.title, time: fmt(x.created_at) })),
      exchangeRate: weekIn > 0 ? Math.round((weekOut / weekIn) * 100) : 0
    }
  },

  // ================= 我的页 =================
  async getProfile(e, ctx) {
    const openid = ctx.openid
    const now = new Date()
    const weekAgo = new Date(now.getTime() - 7 * 86400000)
    const [acc, ledger, orders, recycles, me] = await Promise.all([
      one('SELECT balance, total_in, total_out FROM accounts WHERE openid = ?', [openid]).catch(() => ({ balance: 0, total_in: 0, total_out: 0 })),
      all('SELECT type, amount, title, co2, created_at FROM points_ledger WHERE openid = ? ORDER BY created_at DESC LIMIT 30', [openid]),
      all('SELECT code, goods_name, points, status, created_at, used_at FROM orders WHERE openid = ? ORDER BY created_at DESC LIMIT 20', [openid]),
      all('SELECT code, cat_name, declared_kg, actual_kg, status, status_text, pts, created_at FROM recycles WHERE openid = ? ORDER BY created_at DESC LIMIT 20', [openid]),
      one('SELECT nickname, avatar_url FROM users WHERE openid = ?', [openid]).catch(() => null)
    ])
    let co2 = 0, weekIn = 0, weekOut = 0
    ledger.forEach(x => {
      const t = toDate(x.created_at)
      if (x.type === 'in') { co2 += Number(x.co2 || 0); if (t >= weekAgo) weekIn += x.amount }
      else if (t >= weekAgo) weekOut += x.amount
    })
    return {
      ok: true, openid,
      user: { nickname: (me && me.nickname) || '', avatarUrl: (me && me.avatar_url) || '' },
      balance: acc.balance, totalIn: acc.total_in, totalOut: acc.total_out,
      co2: Math.round(co2 * 100) / 100,
      exchangeRate: weekIn > 0 ? Math.round((weekOut / weekIn) * 100) : 0,
      ledger: ledger.map(x => ({ type: x.type, amount: x.amount, title: x.title, co2: x.co2, time: fmt(x.created_at) })),
      orders: orders.map(x => ({ code: x.code, name: x.goods_name, points: x.points, status: x.status, time: fmt(x.created_at), usedAt: fmt(x.used_at) })),
      recycles: recycles.map(x => ({ code: x.code, catName: x.cat_name, declaredKg: x.declared_kg, actualKg: x.actual_kg, status: x.status, statusText: x.status_text, pts: x.pts, time: fmt(x.created_at) }))
    }
  },

  async updateProfile(e, ctx) {
    const patch = {}
    if (e.nickname !== undefined) {
      const nick = String(e.nickname).replace(/\s+/g, ' ').trim()
      if (!nick) return { ok: false, msg: '昵称不能为空' }
      if (nick.length > 12) return { ok: false, msg: '昵称最多 12 个字' }
      patch.nickname = nick
    }
    if (e.avatarUrl !== undefined) {
      const url = String(e.avatarUrl)
      if (!/^https?:\/\//.test(url) && !/^\/uploads\//.test(url)) return { ok: false, msg: '头像地址非法' }
      if (url.length > 500) return { ok: false, msg: '头像地址过长' }
      patch.avatar_url = url
    }
    if (!Object.keys(patch).length) return { ok: false, msg: '没有要修改的内容' }
    await q('UPDATE users SET ? , updated_at = NOW(3) WHERE openid = ?', [patch, ctx.openid])
    const u = await one('SELECT nickname, avatar_url FROM users WHERE openid = ?', [ctx.openid])
    return { ok: true, user: { nickname: u.nickname, avatarUrl: u.avatar_url } }
  },

  // ================= 步数同步 =================
  // 真机：客户端传 encryptedData + iv，这里用 session_key 解密（AES-128-CBC / PKCS7）
  // 开发模式：客户端上报明文步数 devSteps（模拟器拿不到微信运动数据）
  async syncSteps(e, ctx) {
    const openid = ctx.openid
    const todayStr = ymd(new Date())
    const exist = await one('SELECT steps, pts FROM steps_daily WHERE openid = ? AND day = ?', [openid, todayStr])
    if (exist) return { ok: true, already: true, today: exist.steps, pts: exist.pts, goal: C.STEP_GOAL, percent: pct(exist.steps), msg: '今日已同步过步数，明天再来' }

    let today = 0
    if (IS_DEV) {
      if (e.devSteps === undefined) return { ok: false, msg: '缺少步数' }
      today = Math.max(0, Math.floor(Number(e.devSteps) || 0))
    } else {
      if (!e.encryptedData || !e.iv) return { ok: false, noAuth: true, msg: '未授权微信运动，请在设置中开启' }
      const s = await one('SELECT session_key FROM sessions WHERE token = ? LIMIT 1', [ctx.token])
      if (!s || !s.session_key) return { ok: false, msg: '登录已过期，请重新进入小程序' }
      try {
        const plain = decryptWeRun(s.session_key, e.encryptedData, e.iv)
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
        ;(plain.stepInfoList || []).forEach(x => {
          const ts = x.timestamp > 1e12 ? x.timestamp : x.timestamp * 1000
          if (ts >= dayStart.getTime()) today += x.step || 0
        })
      } catch (err) {
        return { ok: false, msg: '步数解密失败，请重新进入小程序后再试' }
      }
    }

    const pts = Math.min(C.STEP_MAX_PTS, Math.floor(today / 1000) * C.STEP_PTS_PER_1000)
    await tx(async conn => {
      await conn.query('INSERT IGNORE INTO steps_daily (openid, day, steps, pts) VALUES (?, ?, ?, ?)', [openid, todayStr, today, pts])
      if (pts > 0) {
        await conn.query('UPDATE accounts SET balance = balance + ?, total_in = total_in + ? WHERE openid = ?', [pts, pts, openid])
        await conn.query("INSERT INTO points_ledger (openid, type, amount, title, co2, source) VALUES (?, 'in', ?, ?, 0, 'steps')",
          [openid, pts, '步数同步 · 今日 ' + today + ' 步'])
      }
    })
    return {
      ok: true, today, pts, goal: C.STEP_GOAL, percent: pct(today),
      msg: pts > 0 ? '同步成功，今日 ' + today + ' 步，+' + pts + ' 积分' : '同步成功，今日 ' + today + ' 步，满 1000 步开始计积分'
    }
  },

  // ================= 商品 =================
  async listGoods() {
    const list = await all('SELECT id, name, type, points, stock, icon, `desc`, offline FROM goods WHERE offline = 0 ORDER BY id ASC LIMIT 100')
    return { ok: true, list: list.map(g => ({ id: String(g.id), name: g.name, type: g.type, points: g.points, stock: g.stock, icon: g.icon, desc: g.desc })) }
  },

  async manageGoods(e, ctx) {
    const role = await staffRole(ctx.openid)
    if (!role) return { ok: false, code: 'NO_PERMISSION', msg: '无管理权限' }
    if (role !== 'admin' && role !== 'ops') return { ok: false, code: 'NO_PERMISSION', msg: '当前账号角色（' + role + '）不能管理商品' }
    const action = e.action || 'list'

    if (action === 'list') {
      const list = await all('SELECT id, name, type, points, stock, icon, `desc`, offline FROM goods ORDER BY id ASC LIMIT 100')
      return { ok: true, list: list.map(g => ({ id: String(g.id), name: g.name, type: g.type, points: g.points, stock: g.stock, icon: g.icon, desc: g.desc, offline: !!g.offline })) }
    }

    const types = ['抵现', '券', '实物', '虚拟']
    const check = (partial) => {
      const out = {}
      const has = k => e[k] !== undefined
      if (!partial || has('name')) { const n = String(e.name || '').trim(); if (!n || n.length > 30) throw new Error('名称需 1~30 字'); out.name = n }
      if (!partial || has('type')) { if (types.indexOf(e.type) < 0) throw new Error('类型必须是：' + types.join(' / ')); out.type = e.type }
      if (!partial || has('points')) { const p = Number(e.points); if (!Number.isInteger(p) || p < 1 || p > 100000) throw new Error('积分需为 1~100000 的整数'); out.points = p }
      if (!partial || has('stock')) { const s = Number(e.stock); if (!Number.isInteger(s) || s < 0 || s > 99999) throw new Error('库存需为 0~99999 的整数'); out.stock = s }
      if (has('icon')) out.icon = String(e.icon || '').slice(0, 4)
      if (has('desc')) out.desc = String(e.desc || '').slice(0, 60)
      return out
    }

    try {
      if (action === 'add') {
        const g = check(false)
        g.icon = g.icon || '🎁'; g.desc = g.desc || ''
        const r = await q('INSERT INTO goods SET ?', g)
        return { ok: true, id: String(r[0].insertId), msg: '已上架「' + g.name + '」' }
      }
      if (action === 'update') {
        if (!e.id) return { ok: false, msg: '缺少商品 id' }
        const patch = check(true)
        if (e.offline !== undefined) patch.offline = e.offline ? 1 : 0
        if (!Object.keys(patch).length) return { ok: false, msg: '没有要修改的内容' }
        patch.updated_at = new Date()
        const r = await q('UPDATE goods SET ? WHERE id = ? LIMIT 1', [patch, Number(e.id)])
        if (!r[0].affectedRows) return { ok: false, msg: '商品不存在' }
        return { ok: true, msg: '已保存' }
      }
    } catch (err) {
      return { ok: false, msg: err.message }
    }
    return { ok: false, msg: '未知操作：' + action }
  },

  // ================= 旧物回收 =================
  async submitRecycle(e, ctx) {
    const openid = ctx.openid
    const c = C.CATEGORIES[e.cat]
    if (!c) return { ok: false, msg: '品类不正确' }
    const kg = Number(e.kg)
    if (!(kg > 0)) return { ok: false, msg: '重量必须大于 0' }
    if (kg > C.LIMITS.MAX_SINGLE_KG) return { ok: false, msg: '单笔最多计 ' + C.LIMITS.MAX_SINGLE_KG + 'kg，请分批提交或到回收点现场称重' }
    if (!e.photo || typeof e.photo !== 'string') return { ok: false, msg: '缺少物品照片' }

    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
    const cnt = await one('SELECT COUNT(*) AS n FROM recycles WHERE openid = ? AND created_at >= ?', [openid, dstr(dayStart)])
    if (cnt.n >= 5) return { ok: false, msg: '今日提交已达 5 单，明天再来吧' }

    const preview = C.calcPoints(e.cat, kg, e.diff)
    const needAudit = kg > 10 || preview.pts > 1500

    // 6 位单码全局唯一，撞码重试
    let code = '', inserted = false
    for (let i = 0; i < 5 && !inserted; i++) {
      code = String(crypto.randomInt(100000, 1000000))
      try {
        await q('INSERT INTO recycles (openid, code, cat, cat_name, declared_kg, co2, pts, diff, photo, note, status, status_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
          openid, code, e.cat, c.name, kg, preview.co2, preview.pts, Number(e.diff) || C.DIFFICULTY.NEAR,
          String(e.photo).slice(0, 500), String(e.note || '').slice(0, 200),
          needAudit ? 'pending_audit' : 'pending_verify', needAudit ? '人工审核中' : '待回收点核验'
        ])
        inserted = true
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err
      }
    }
    if (!inserted) return { ok: false, msg: '单码生成失败，请重试' }

    return {
      ok: true, code, pts: preview.pts, co2: preview.co2, needAudit,
      msg: needAudit ? '回收单 ' + code + ' 已提交，超过 10kg 需人工审核' : '回收单 ' + code + ' 已提交，请送到回收点核验'
    }
  },

  async verifyRecycle(e, ctx) {
    const role = await staffRole(ctx.openid)
    if (!role) return { ok: false, code: 'NO_PERMISSION', msg: '无核验权限，请先加入工作人员白名单' }

    const kg = Number(e.actualKg)
    if (!(kg > 0)) return { ok: false, msg: '请填写实称重量' }
    if (kg > C.LIMITS.MAX_SINGLE_KG) return { ok: false, msg: '超过 20kg，请分批或联系运营' }

    const rec = await one('SELECT * FROM recycles WHERE code = ? LIMIT 1', [String(e.code)])
    if (!rec) return { ok: false, msg: '单码无效，请核对用户出示的回收单' }
    if (rec.status === 'done') return { ok: false, msg: '该单已核验过，请勿重复发放' }
    if (rec.status === 'rejected') return { ok: false, msg: '该单已被驳回' }
    if (rec.status === 'pending_audit') return { ok: false, msg: '该单在人工审核队列，请联系运营人员' }

    const calc = C.calcPoints(rec.cat, kg, Number(rec.diff))

    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0)
    const dayIn = await sumInSince(rec.openid, dayStart)
    const monthIn = await sumInSince(rec.openid, monthStart)
    if (dayIn + calc.pts > C.LIMITS.MAX_DAY_POINTS) return { ok: false, msg: '该用户今日入账将超上限 ' + C.LIMITS.MAX_DAY_POINTS + '，本单请转人工审核' }
    if (monthIn + calc.pts > C.LIMITS.MAX_MONTH_POINTS) return { ok: false, msg: '该用户本月入账将超上限，本单请转人工审核' }

    const err = await tx(async conn => {
      const r = await conn.query("UPDATE recycles SET status = 'done', status_text = '核验通过', actual_kg = ?, co2 = ?, pts = ?, verified_by = ?, verified_at = NOW(3) WHERE id = ? AND status = 'pending_verify' LIMIT 1",
        [kg, calc.co2, calc.pts, ctx.openid, rec.id])
      if (!r.affectedRows) throw new Error('该单已被处理')
      await grantPoints(conn, rec.openid, calc.pts, '旧物回收 · ' + rec.cat_name + ' ' + kg.toFixed(1) + 'kg', calc.co2, 'recycle')
    }).catch(x => x)
    if (err) return { ok: false, msg: err.message }

    return { ok: true, catName: rec.cat_name, actualKg: kg, pts: calc.pts, co2: calc.co2, msg: '核验通过，已发放 ' + calc.pts + ' 积分' }
  },

  async auditRecycle(e, ctx) {
    const role = await staffRole(ctx.openid)
    if (!role) return { ok: false, code: 'NO_PERMISSION', msg: '无审核权限' }
    const action = e.action || 'list'

    if (action === 'list') {
      const list = await all("SELECT id, code, cat_name, declared_kg, pts, photo, note FROM recycles WHERE status = 'pending_audit' ORDER BY created_at ASC LIMIT 50")
      return {
        ok: true,
        list: list.map(x => ({
          id: String(x.id), code: x.code, catName: x.cat_name, declaredKg: Number(x.declared_kg), pts: x.pts, photo: x.photo,
          reason: x.note || (x.declared_kg > 10 ? '单笔超 10kg' : '单笔积分超阈值')
        }))
      }
    }

    if (action === 'approve') {
      if (!e.id) return { ok: false, msg: '缺少单据 ID' }
      const rec = await one('SELECT * FROM recycles WHERE id = ? LIMIT 1', [Number(e.id)])
      if (!rec) return { ok: false, msg: '单据不存在' }
      if (rec.status !== 'pending_audit') return { ok: false, msg: '该单不在待审状态' }

      const weight = Number(e.kg) > 0 ? Number(e.kg) : Number(rec.declared_kg)
      if (weight > C.LIMITS.MAX_SINGLE_KG) return { ok: false, msg: '超过 20kg，请分批处理' }
      const calc = C.calcPoints(rec.cat, weight, Number(rec.diff))

      const err = await tx(async conn => {
        const r = await conn.query("UPDATE recycles SET status = 'done', status_text = '审核通过', actual_kg = ?, co2 = ?, pts = ?, verified_by = ?, verified_at = NOW(3) WHERE id = ? AND status = 'pending_audit' LIMIT 1",
          [weight, calc.co2, calc.pts, ctx.openid, rec.id])
        if (!r.affectedRows) throw new Error('该单已被处理')
        await grantPoints(conn, rec.openid, calc.pts, '旧物回收 · ' + rec.cat_name + ' ' + weight.toFixed(1) + 'kg（人工审核）', calc.co2, 'recycle')
      }).catch(x => x)
      if (err) return { ok: false, msg: err.message }

      return { ok: true, pts: calc.pts, co2: calc.co2, msg: '审核通过，已发放 ' + calc.pts + ' 积分' }
    }

    if (action === 'reject') {
      if (!e.id) return { ok: false, msg: '缺少单据 ID' }
      const r = await q("UPDATE recycles SET status = 'rejected', status_text = '审核驳回', reject_reason = ?, verified_by = ?, verified_at = NOW(3) WHERE id = ? AND status = 'pending_audit' LIMIT 1",
        [String(e.reason || '不符合回收标准').slice(0, 200), ctx.openid, Number(e.id)])
      if (!r[0].affectedRows) return { ok: false, msg: '该单已被处理' }
      return { ok: true, msg: '已驳回' }
    }
    return { ok: false, msg: '未知操作：' + action }
  },

  // ================= 兑换 =================
  async redeem(e, ctx) {
    const openid = ctx.openid
    const goodsId = Number(e.goodsId)
    const result = await tx(async conn => {
      const [[g]] = await conn.query('SELECT * FROM goods WHERE id = ? FOR UPDATE', [goodsId])
      if (!g || g.offline) throw new Error('商品已下架')
      if (g.stock <= 0) throw new Error('已售罄')
      const [[acc]] = await conn.query('SELECT balance FROM accounts WHERE openid = ? FOR UPDATE', [openid])
      const balance = acc ? acc.balance : 0
      if (balance < g.points) throw new Error('积分不足，还差 ' + (g.points - balance))

      const r = await conn.query('UPDATE goods SET stock = stock - 1 WHERE id = ? AND stock > 0 LIMIT 1', [goodsId])
      if (!r.affectedRows) throw new Error('已售罄')

      if (!acc) await conn.query('INSERT INTO accounts (openid) VALUES (?)', [openid])
      await conn.query('UPDATE accounts SET balance = balance - ?, total_out = total_out + ? WHERE openid = ?', [g.points, g.points, openid])

      let code = rndCode(8, CODE_CH)
      for (let i = 0; i < 5; i++) {
        try {
          await conn.query('INSERT INTO orders (openid, code, goods_id, goods_name, points) VALUES (?, ?, ?, ?, ?)', [openid, code, goodsId, g.name, g.points])
          break
        } catch (err) {
          if (err.code !== 'ER_DUP_ENTRY') throw err
          code = rndCode(8, CODE_CH)
        }
      }
      await conn.query("INSERT INTO points_ledger (openid, type, amount, title, co2, source) VALUES (?, 'out', ?, ?, 0, 'redeem')",
        [openid, g.points, '兑换 · ' + g.name])
      return { code, name: g.name, points: g.points }
    }).catch(x => x)
    if (result instanceof Error) return { ok: false, msg: result.message }
    return { ok: true, ...result, yuan: (result.points / 100).toFixed(2), msg: '兑换成功，兑换码 ' + result.code }
  },

  async verifyCode(e, ctx) {
    const role = await staffRole(ctx.openid)
    if (!role) return { ok: false, code: 'NO_PERMISSION', msg: '无核销权限，请先加入工作人员白名单' }
    const code = String(e.code || '').trim().toUpperCase()
    const o = await one('SELECT * FROM orders WHERE code = ? LIMIT 1', [code])
    if (!o) return { ok: false, msg: '兑换码不存在，请核对后重试' }
    if (o.status === 'used') return { ok: false, used: true, msg: '该码已被使用', detail: o.goods_name + ' · 核销于 ' + fmt(o.used_at) }
    // 条件更新：同一码两人同时核销，只有一个能成功
    const r = await q("UPDATE orders SET status = 'used', used_at = NOW(3) WHERE code = ? AND status = 'unused' LIMIT 1", [code])
    if (!r[0].affectedRows) return { ok: false, used: true, msg: '该码已被使用' }
    return { ok: true, name: o.goods_name, points: o.points, yuan: (o.points / 100).toFixed(2), msg: '核销成功' }
  }
}

function pct(steps) { return Math.min(100, Math.round((steps / C.STEP_GOAL) * 100)) }

// 微信运动数据解密：AES-128-CBC，key/iv 均 base64
function decryptWeRun(sessionKey, encryptedData, iv) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', Buffer.from(sessionKey, 'base64'), Buffer.from(iv, 'base64'))
  decipher.setAutoPadding(true)
  let decoded = decipher.update(Buffer.from(encryptedData, 'base64'), 'binary', 'utf8')
  decoded += decipher.final('utf8')
  return JSON.parse(decoded)
}

module.exports = { handlers, staffRole, tx, IS_DEV }
