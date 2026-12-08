// 连接自检：node check-db.js  →  输出连接结果到 _db_check.txt
const fs = require('fs')
const path = require('path')
const mysql = require('mysql2/promise')
try { process.loadEnvFile(path.join(__dirname, '.env')) } catch (e) {}
const out = []
const cfg = {
  host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
  allowPublicKeyRetrieval: true
}
out.push('目标: ' + cfg.user + '@' + cfg.host + ':' + cfg.port + '  密码: ' + (cfg.password && cfg.password !== 'CHANGE_ME' ? '已设置(' + cfg.password.length + ' 位)' : '未设置'))
;(async () => {
  try {
    const c = await mysql.createConnection(cfg)
    const [[v]] = await c.query('SELECT VERSION() AS v')
    out.push('连接成功 · MySQL ' + v.v)
    const [dbs] = await c.query('SHOW DATABASES')
    out.push('可见数据库: ' + dbs.map(x => Object.values(x)[0]).filter(n => !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(n)).join(', '))
    await c.end()
  } catch (e) {
    out.push('连接失败 · code=' + e.code + ' · ' + e.message)
    if (e.code === 'ER_ACCESS_DENIED_ERROR') out.push('→ 账号或密码不对。请把 .env 里的 DB_PASSWORD 改成 Navicat 用的密码')
    if (e.code === 'ER_NOT_SUPPORTED_AUTH_MODE') out.push('→ 认证插件不兼容（caching_sha2_password），可执行: ALTER USER \'root\'@\'localhost\' IDENTIFIED WITH mysql_native_password BY \'密码\';')
  }
  fs.writeFileSync(path.join(__dirname, '_db_check.txt'), out.join('\n'))
})()
