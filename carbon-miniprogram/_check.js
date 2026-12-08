// 静态自检：JSON 合法性、页面四件套完整性、JS 语法、WXML 标签配对
const fs = require('fs')
const path = require('path')

const root = 'E:/tanji-miniprogram'
const errors = []
const warns = []
const ok = []

function read(p) { return fs.readFileSync(p, 'utf8') }

// 1. JSON
const jsonFiles = []
function walk(dir) {
  fs.readdirSync(dir).forEach(f => {
    const p = path.join(dir, f)
    const st = fs.statSync(p)
    if (st.isDirectory()) {
      if (f === 'node_modules') return
      walk(p)
    } else if (f.endsWith('.json')) {
      jsonFiles.push(p)
    }
  })
}
walk(root)

jsonFiles.forEach(p => {
  try { JSON.parse(read(p)) ; ok.push('JSON ok: ' + path.relative(root, p)) }
  catch (e) { errors.push('JSON 非法: ' + path.relative(root, p) + ' → ' + e.message) }
})

// 2. app.json 页面四件套
const appJson = JSON.parse(read(path.join(root, 'miniprogram/app.json')))
appJson.pages.forEach(pg => {
  const base = path.join(root, 'miniprogram', pg)
  ;['.js', '.json', '.wxml', '.wxss'].forEach(ext => {
    if (!fs.existsSync(base + ext)) errors.push('缺文件: ' + pg + ext)
    else ok.push('存在: ' + pg + ext)
  })
})

// tabBar 页面必须存在于 pages
if (appJson.tabBar) {
  appJson.tabBar.list.forEach(t => {
    if (appJson.pages.indexOf(t.pagePath) < 0) errors.push('tabBar 页面未注册: ' + t.pagePath)
  })
  if (appJson.tabBar.list.length < 2 || appJson.tabBar.list.length > 5) errors.push('tabBar 数量必须在 2~5')
  appJson.tabBar.list.forEach(t => {
    if (!t.iconPath) warns.push('tabBar 项无图标（纯文字也能跑）: ' + t.text)
  })
}

// 3. JS 语法（用 Function 构造做粗检，不执行）
const jsFiles = []
function walkJs(dir) {
  fs.readdirSync(dir).forEach(f => {
    const p = path.join(dir, f)
    const st = fs.statSync(p)
    if (st.isDirectory()) { if (f !== 'node_modules') walkJs(p) }
    else if (f.endsWith('.js')) jsFiles.push(p)
  })
}
walkJs(root)

jsFiles.forEach(p => {
  const src = read(p)
  const rel = path.relative(root, p)
  // 云函数是 CommonJS，小程序端是 ESM；分开检测
  if (rel.indexOf('cloudfunctions') === 0) {
    try { new Function('require', 'module', 'exports', '__dirname', src); ok.push('JS ok: ' + rel) }
    catch (e) { errors.push('JS 语法错误: ' + rel + ' → ' + e.message) }
  } else {
    // 小程序端为 ESM：交给 node 原生 ESM 检查器（子进程 stdin）
    const { execFileSync } = require('child_process')
    try {
      execFileSync(process.execPath, ['--input-type=module', '--check'], {
        input: src, stdio: ['pipe', 'pipe', 'pipe']
      })
      ok.push('JS ok: ' + rel)
    } catch (e) {
      errors.push('JS 语法错误: ' + rel + ' → ' + String(e.stderr || e.message).split('\n')[0])
    }
  }
})

// 4. WXML 标签配对粗检
const wxmlFiles = jsFiles.filter(f => f.endsWith('.wxml'))
function walkWxml(dir) {
  fs.readdirSync(dir).forEach(f => {
    const p = path.join(dir, f)
    const st = fs.statSync(p)
    if (st.isDirectory()) { if (f !== 'node_modules') walkWxml(p) }
    else if (f.endsWith('.wxml')) wxmlFiles.push(p)
  })
}
walkWxml(root)

const SELF_CLOSING = ['input', 'image', 'icon', 'progress', 'checkbox', 'radio', 'switch', 'slider', 'textarea', 'canvas', 'map', 'video', 'audio']
wxmlFiles.forEach(p => {
  const rel = path.relative(root, p)
  const src = read(p)
  const stack = []
  const re = /<\/?([a-zA-Z][\w-]*)([^>]*)>/g
  let m
  let bad = false
  while ((m = re.exec(src))) {
    const full = m[0]
    const tag = m[1]
    if (full.startsWith('</')) {
      if (stack.length && stack[stack.length - 1] === tag) stack.pop()
      else { errors.push('WXML 标签不匹配: ' + rel + ' 遇到 </' + tag + '>，栈顶是 ' + (stack[stack.length - 1] || '空')); bad = true; break }
    } else {
      if (full.endsWith('/>')) continue
      if (SELF_CLOSING.indexOf(tag) >= 0) continue
      stack.push(tag)
    }
  }
  if (!bad) {
    if (stack.length) errors.push('WXML 未闭合: ' + rel + ' → 未闭合 ' + stack.join(','))
    else ok.push('WXML ok: ' + rel)
  }
})

// 5. WXML 里引用的 data 字段是否在 JS 中声明（粗检，只查 bind 事件方法存在性）
wxmlFiles.forEach(p => {
  const rel = path.relative(root, p)
  const src = read(p)
  const jsPath = p.replace('.wxml', '.js')
  if (!fs.existsSync(jsPath)) return
  const js = read(jsPath)
  const handlers = []
  const re = /\b(?:bind|catch)(?::)?[a-zA-Z]+\s*=\s*"([^"{}]+)"/g
  let m
  while ((m = re.exec(src))) {
    const name = m[1].trim()
    if (name && handlers.indexOf(name) < 0) handlers.push(name)
  }
  handlers.forEach(h => {
    const re2 = new RegExp('(^|[^\\w])' + h + '\\s*(\\(|:)', 'm')
    if (!re2.test(js)) errors.push('事件方法未定义: ' + rel + ' → ' + h + '()')
  })
})

console.log('=== OK (' + ok.length + ') ===')
ok.forEach(x => console.log('  ' + x))
console.log('\n=== WARN (' + warns.length + ') ===')
warns.forEach(x => console.log('  ' + x))
console.log('\n=== ERROR (' + errors.length + ') ===')
errors.forEach(x => console.log('  ' + x))
console.log('\nRESULT: ' + (errors.length ? 'FAIL' : 'PASS'))
