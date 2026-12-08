// 数据库连接 + 自动建库建表（幂等，启动时执行一次）
const fs = require('fs')
const path = require('path')
const mysql = require('mysql2/promise')

// 读 .env（Node 20.12+ 自带 loadEnvFile；没有就手动解析）
try {
  if (fs.existsSync(path.join(__dirname, '.env'))) process.loadEnvFile(path.join(__dirname, '.env'))
} catch (e) {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8')
  env.split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  })
}

const DB = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'tanji'
}

const baseOpts = {
  host: DB.host, port: DB.port, user: DB.user, password: DB.password, charset: 'utf8mb4',
  // MySQL 8 默认 caching_sha2_password，本机非 TLS 连接需允许取公钥
  allowPublicKeyRetrieval: true
}

const pool = mysql.createPool(Object.assign({}, baseOpts, {
  database: DB.database,
  waitForConnections: true, connectionLimit: 10,
  dateStrings: true, timezone: 'local'
}))

// 池连的是 tanji 库；建库时库可能还不存在，用不带库名的连接
function adminPool() {
  return mysql.createPool(baseOpts)
}

async function ensureSchema(log) {
  const admin = adminPool()
  try {
    await admin.query('CREATE DATABASE IF NOT EXISTS `' + DB.database + '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci')
  } finally {
    await admin.end()
  }

  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
  // 去注释后按 ; 切分，逐条执行（CREATE 均为 IF NOT EXISTS，可重复跑）
  const statements = sql
    .replace(/--[^\n]*/g, '')
    .split(/;\s*\n/)
    .map(s => s.trim())
    .filter(s => s && !/^USE\s/i.test(s))
  for (const st of statements) {
    try { await pool.query(st) }
    catch (e) { if (log) log('建表语句跳过：' + e.message) }
  }

  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM goods')
  if (n === 0) {
    const seed = [
      ['食堂窗口抵现 5 元', '抵现', 500, 20, '🍚', '一食堂 3 号窗口 · 单次最多抵 10 元'],
      ['校园超市 10 元券', '券', 1000, 10, '🛒', 'XX 超市收银台 · 全场通用'],
      ['二手教材《数据结构》', '实物', 300, 5, '📘', '平台自营 · 回收点自提'],
      ['二手教材《高等数学》', '实物', 800, 5, '📗', '平台自营 · 回收点自提'],
      ['碳迹首批徽章', '虚拟', 200, 999, '🌱', '个人主页展示 · 限量供应']
    ]
    for (const g of seed) {
      await pool.query('INSERT INTO goods (name, type, points, stock, icon, `desc`) VALUES (?, ?, ?, ?, ?, ?)', g)
    }
    if (log) log('已写入 ' + seed.length + ' 个初始商品')
  }
  return true
}

module.exports = { pool, ensureSchema, DB }
