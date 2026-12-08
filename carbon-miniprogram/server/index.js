// 碳迹 · 小程序后端服务
// 启动：node index.js   （先 npm install）
// 接口约定：POST /api/login 无需登录；其余 POST /api/<操作名>，请求头 Authorization: Bearer <token>
// 操作名与小程序端 utils/api.js 里的名字一一对应：getHome / getProfile / syncSteps / listGoods / ...
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const express = require('express')
const { pool, ensureSchema } = require('./db')
const { handlers } = require('./handlers')

const PORT = Number(process.env.PORT || 3000)
const PUBLIC_BASE = process.env.PUBLIC_BASE || ('http://127.0.0.1:' + PORT)
const UPLOAD_DIR = path.join(__dirname, 'uploads')
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const app = express()
app.use(express.json({ limit: '6mb' }))
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d' }))

const ok = (res, data) => res.json(data)
const fail = (res, msg) => res.json({ ok: false, msg })

// ---- 登录 ----
app.post('/api/login', async (req, res) => {
  try { ok(res, await handlers.login(req.body || {})) }
  catch (e) { console.error('[login]', e); fail(res, '登录失败，请重试') }
})

// ---- 身份校验：token → openid ----
async function auth(req, res, next) {
  const h = req.headers.authorization || ''
  const token = h.startsWith('Bearer ') ? h.slice(7) : (req.body && req.body.token)
  if (!token) return res.status(401).json({ ok: false, code: 'NO_AUTH', msg: '未登录' })
  try {
    const [[s]] = await pool.query('SELECT openid, session_key FROM sessions WHERE token = ? LIMIT 1', [token])
    if (!s) return res.status(401).json({ ok: false, code: 'NO_AUTH', msg: '登录已过期，请重新进入小程序' })
    req.ctx = { openid: s.openid, token }
    next()
  } catch (e) {
    console.error('[auth]', e)
    res.status(500).json({ ok: false, msg: '服务异常' })
  }
}

// ---- 统一业务入口 ----
app.post('/api/:name', auth, async (req, res) => {
  const fn = handlers[req.params.name]
  if (!fn) return fail(res, '未知接口：' + req.params.name)
  try {
    const r = await fn(req.body || {}, req.ctx)
    ok(res, r)
  } catch (e) {
    console.error('[' + req.params.name + ']', e)
    fail(res, '服务异常，请稍后重试')
  }
})

// （头像上传走统一入口：POST /api/uploadAvatar { ext, data: base64 }，见 handlers.js）

app.get('/health', async (req, res) => {
  try {
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM goods')
    res.json({ ok: true, db: 'up', goods: n, devMode: !process.env.WX_APPID || !process.env.WX_SECRET, time: new Date().toISOString() })
  } catch (e) {
    res.status(500).json({ ok: false, msg: e.message })
  }
})

app.get('/', (req, res) => res.send('碳迹后端运行中 · GET /health 查看状态'))

ensureSchema(msg => console.log('[db] ' + msg))
  .then(() => {
    app.listen(PORT, () => {
      console.log('碳迹后端已启动：http://127.0.0.1:' + PORT + '   （手机访问请用 ' + PUBLIC_BASE + '）')
      if (!process.env.WX_APPID || !process.env.WX_SECRET) console.log('[warn] 开发模式：未配置 WX_APPID/WX_SECRET，openid 用设备号模拟，步数按客户端上报')
    })
  })
  .catch(e => {
    console.error('数据库连接失败，请检查 .env 里的 DB_* 配置：', e.message)
    process.exit(1)
  })
