#!/usr/bin/env node
/**
 * 云染千纹 · 服务器管理控制台（v2：整机视角）
 *
 * 分区：服务器总览 / 服务器日志 / 云染千纹 / DeepSeek / 审计
 * 安全：127.0.0.1 监听 + nginx 8444 TLS + scrypt 凭据 + HttpOnly/Secure/SameSite Cookie
 *       + CSRF 头 + 登录限流 + 命令白名单（execFile argv，绝不拼 shell）+ 全量审计
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
/* 运维中心扩展模块：独立文件，缺失时主程序照常运行 */
let opsModule = null;
try {
  opsModule = await import("/opt/yunran-console/ops-module.mjs");
} catch (e) {
  console.error("[ops] 扩展模块加载失败，运维中心不可用：", e.message);
}

const PORT = 8092;
const BIND = "127.0.0.1";
const CRED_PATH = "/etc/yunran-console/credentials.json";
const AUDIT_DIR = "/var/log/yunran-console";
const AUDIT_LOG = path.join(AUDIT_DIR, "audit.log");
const DB = "/srv/yunran/.data/yunran-auth.db";
const MAINTENANCE_FILE = "/var/lib/yunran-console/maintenance.json";
const DEFAULT_MAINTENANCE = {
  enabled: false,
  message: "服务器正在停服维护，请用户静候通知",
  exempt: ["admin", "landadmin"],
};

function readMaintenance() {
  try {
    return { ...DEFAULT_MAINTENANCE, ...JSON.parse(fs.readFileSync(MAINTENANCE_FILE, "utf8")) };
  } catch {
    return { ...DEFAULT_MAINTENANCE };
  }
}

function writeMaintenance(state) {
  fs.mkdirSync(path.dirname(MAINTENANCE_FILE), { recursive: true });
  const tmp = MAINTENANCE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, MAINTENANCE_FILE);
}

/** 豁免名单里的超管不允许被删除或强制下线 */
function isProtectedUser(username) {
  const name = String(username || "").toLowerCase();
  return (readMaintenance().exempt || []).some((x) => String(x).toLowerCase() === name);
}

const SESSION_TTL_MS = 30 * 60 * 1000;
const IDLE_TTL_MS = 10 * 60 * 1000;
const MAX_BODY = 4096;
const MAX_OUTPUT = 16 * 1024;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;

const SERVICES = ["nginx", "yunran", "dsh-web", "landing-status", "yunran-console"];
const APP_SERVICES = new Set(["nginx", "yunran", "dsh-web", "landing-status", "yunran-console"]);

/**
 * 允许在控制台里启停的业务服务。
 * 刻意不含 nginx / landing-auth / yunran-console —— 停掉它们会让控制台本身失联。
 */
const MANAGE_SERVICES = new Set(["yunran", "dsh-web"]);

fs.mkdirSync(AUDIT_DIR, { recursive: true });

/* ---------------- 凭据与会话 ---------------- */
function loadCredentials() {
  return JSON.parse(fs.readFileSync(CRED_PATH, "utf8"));
}

function verifyPassword(password, cred) {
  const derived = crypto.scryptSync(password, Buffer.from(cred.salt, "hex"), 64, {
    N: cred.N || 16384,
    r: cred.r || 8,
    p: cred.p || 1,
  });
  const expected = Buffer.from(cred.hash, "hex");
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

const sessions = new Map();

const uaHash = (req) =>
  crypto.createHash("sha256").update(String(req.headers["user-agent"] || "")).digest("hex").slice(0, 16);

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function currentSession(req) {
  const token = parseCookies(req).yc_sess;
  if (!token) return null;
  const s = sessions.get(token);
  const now = Date.now();
  if (!s || now > s.hardExp || now - s.lastSeen > IDLE_TTL_MS || s.ua !== uaHash(req)) {
    if (s) sessions.delete(token);
    return null;
  }
  s.lastSeen = now;
  s.exp = s.hardExp;
  // 会话漂移到另一个来源 IP：不阻断（移动网络会漂移），但留痕，便于审计追溯
  const nowIp = clientIp(req);
  if (s.ip && s.ip !== "?" && nowIp !== s.ip && !(s.ipWarned && now - s.ipWarned < 60_000)) {
    s.ipWarned = now;
    audit({ user: s.user, ip: nowIp, action: "session:ip-change", status: "warn", detail: s.ip });
  }
  return { token, ...s };
}

setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.exp < now) sessions.delete(t);
}, 60_000).unref();

/* ---------------- 基础工具 ---------------- */
function json(res, code, data, headers = {}) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("bad json"));
      }
    });
    req.on("error", reject);
  });
}

function audit(entry) {
  try {
    fs.appendFileSync(AUDIT_LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch {}
}

/* ---------------- 真实 IP 与防套壳 ---------------- */
const FAIL_STORE = "/var/lib/yunran-console/login-fails.json";

function normIp(ip) {
  if (!ip) return "?";
  return String(ip).replace(/^::ffff:/, "").trim();
}

/** 真实客户端 IP：只认 nginx 覆写的 X-Real-IP，其次取 socket 地址 */
function clientIp(req) {
  const xri = req.headers["x-real-ip"];
  if (typeof xri === "string" && xri.trim()) return normIp(xri);
  return normIp(req.socket.remoteAddress);
}

/**
 * 防套壳：拒绝任何经过二次代理/伪造转发头的请求。
 * 返回 { ok, ip, reason }
 */
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

/** 封禁态判定（只由登录接口消费） */
function banActive(rec, now = Date.now()) {
  return !!(rec && rec.bannedUntil && rec.bannedUntil > now);
}

/**
 * 防套壳 / 允许名单。**不再承担封禁判定**（2026-12-05 修复 P0）：
 * 原实现把所有 API 前置拦在封禁里，同一 IP 连续 5 次失败后，
 * 连「已登录会话」与「解封接口」一起被锁死 —— 运维被自己关在门外。
 * 现在封禁只作用于 POST /admin/api/login；已认证请求永不因 IP 被封而失效。
 */
function guardIp(req) {
  const ip = clientIp(req);
  const xff = req.headers["x-forwarded-for"];
  const xri = req.headers["x-real-ip"];

  // nginx 会把 XFF 覆写成单跳 $remote_addr；出现逗号说明中途还有别的代理
  if (typeof xff === "string" && xff.includes(",")) return { ok: false, ip, reason: "multi-hop-xff" };
  if (typeof xff === "string" && typeof xri === "string" && normIp(xff) !== normIp(xri)) {
    return { ok: false, ip, reason: "xff-mismatch" };
  }
  // CDN/网关常见头，出现即视为套壳
  for (const h of ["cf-connecting-ip", "true-client-ip", "x-client-ip", "forwarded", "via", "x-proxy-id", "x-original-forwarded-for"]) {
    if (req.headers[h]) return { ok: false, ip, reason: `proxy-header:${h}` };
  }

  // 允许名单（可选）：存在且非空时只放行名单内。
  // 本机豁免：8092 只监听 127.0.0.1，本机即运维/验证通道；
  // 注意**只豁免允许名单，不豁免上面的套壳头判定**（否则反套壳等于形同虚设）。
  if (!LOOPBACK_IPS.has(ip)) {
    const allow = loadAllowlist();
    if (allow.length && !allow.some((entry) => ipInRange(ip, entry))) {
      return { ok: false, ip, reason: "not-allowlisted" };
    }
  }
  return { ok: true, ip, reason: "" };
}

function loadAllowlist() {
  try {
    const data = JSON.parse(fs.readFileSync("/etc/yunran-console/allowlist.json", "utf8"));
    return Array.isArray(data.allow) ? data.allow.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

/** 支持 IPv4 / IPv4 CIDR / 精确 IPv6 字符串 */
function ipInRange(ip, entry) {
  if (!entry) return false;
  if (entry === ip) return true;
  if (!entry.includes("/")) return false;
  const [base, bitsRaw] = entry.split("/");
  const bits = Number(bitsRaw);
  const a = ipv4ToInt(ip), b = ipv4ToInt(base);
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

/* 登录失败持久化（重启不丢）
   读路径加了 mtime 缓存：概览每 2 秒轮询一次，原实现每次都读盘。 */
let failsCache = { mtimeMs: -1, data: {} };
function readFails() {
  try {
    const st = fs.statSync(FAIL_STORE);
    if (st.mtimeMs === failsCache.mtimeMs) return failsCache.data;
    const data = JSON.parse(fs.readFileSync(FAIL_STORE, "utf8"));
    failsCache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return {};
  }
}
function writeFails(data) {
  try {
    fs.mkdirSync(path.dirname(FAIL_STORE), { recursive: true });
    fs.writeFileSync(FAIL_STORE, JSON.stringify(data));
    failsCache = { mtimeMs: fs.statSync(FAIL_STORE).mtimeMs, data };
  } catch {}
}



function run(argv, { cwd = "/srv/yunran", timeout = 15_000 } = {}) {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { cwd, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === "number" ? err.code : 0, out: `${stdout || ""}${stderr ? `\n[stderr]\n${stderr}` : ""}`.trim() });
    });
  });
}

const sqliteJson = async (sql, timeout = 10_000) => {
  const r = await run(["sqlite3", "-json", DB, sql], { timeout });
  if (!r.out) return [];
  try {
    const parsed = JSON.parse(r.out);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const sqlExec = async (sql) => run(["sqlite3", DB, sql], { timeout: 10_000 });
const qs = (v) => "'" + String(v ?? "").replace(/'/g, "''") + "'";

/**
 * 审批通过后下发的一次性密钥：24 位 base32，与 Next.js 端 hashKey 完全一致，
 * 否则主管在这里签的钥匙拿到前台会验不过。
 */
function makeAdminKey() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(24);
  let raw = "";
  for (let i = 0; i < 24; i += 1) raw += alphabet[bytes[i] % alphabet.length];
  const plaintext = `${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}-${raw.slice(18)}`;
  const normalized = plaintext.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const salt = crypto.createHash("sha256").update(`yunran-admin-key:${normalized}`).digest("hex").slice(0, 32);
  const hash = `k1$${salt}$${crypto.createHash("sha256").update(`${salt}:${normalized}`).digest("hex")}`;
  return { plaintext, prefix: normalized.slice(0, 8), hash };
}

/* ---------------- 采集 ---------------- */
let overviewCache = { at: 0, data: null };
function parseMem() {
  const t = fs.readFileSync("/proc/meminfo", "utf8");
  const get = (k) => Number((t.match(new RegExp(`${k}:\\s+(\\d+) kB`)) || [])[1] || 0);
  return { totalMB: Math.round(get("MemTotal") / 1024), usedMB: Math.round((get("MemTotal") - get("MemAvailable")) / 1024) };
}
const parseLoad = () => fs.readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).map(Number);
const parseUptime = () => Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]);

async function servicesMap() {
  const out = {};
  const res = await Promise.all(SERVICES.map((s) => run(["systemctl", "is-active", s], { timeout: 4000 })));
  SERVICES.forEach((s, i) => (out[s] = res[i].out || "unknown"));
  return out;
}

async function buildInfo() {
  try {
    const nums = fs
      .readdirSync("/var/log")
      .map((f) => (f.match(/^yunran-build(\d+)\.log$/) || [])[1])
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => b - a);
    if (!nums.length) return null;
    const st = fs.statSync(`/var/log/yunran-build${nums[0]}.log`);
    return { latest: `BUILD${nums[0]}`, at: st.mtime.toISOString(), total: nums.length };
  } catch {
    return null;
  }
}

async function dbCounts() {
  const rows = await sqliteJson(
    "SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM published_works) AS works,(SELECT COUNT(*) FROM media) AS media,(SELECT COUNT(*) FROM sessions WHERE expires_at > datetime('now')) AS sessions;",
  );
  return rows[0] || null;
}

/* ---------------- 在线名单 ---------------- */
const ACCESS_LOGS = {
  appHttps: "/var/log/nginx/yunran.ssl.access.log",
  appHttp: "/var/log/nginx/yunran.access.log",
  landing: "/var/log/nginx/landing.access.log",
  console: "/var/log/nginx/console.access.log",
  dsh: "/var/log/nginx/dsh.access.log",
};

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function parseLogTime(text) {
  // 03/Dec/2026:16:46:15 +0800
  const m = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})$/.exec(text.trim());
  if (!m) return NaN;
  const [, dd, mon, yyyy, hh, mi, ss, tz] = m;
  const iso = `${yyyy}-${String(MONTHS[mon] + 1).padStart(2, "0")}-${dd}T${hh}:${mi}:${ss}${tz.slice(0, 3)}:${tz.slice(3)}`;
  return Date.parse(iso);
}

async function scanAccessLogs(windowSec) {
  const now = Date.now();
  const since = now - windowSec * 1000;
  const buckets = new Map(); // ip -> { ip, hits, lastSeen, lastPath, sources:Set, status400 }

  await Promise.all(
    Object.entries(ACCESS_LOGS).map(async ([source, file]) => {
      if (!fs.existsSync(file)) return;
      const r = await run(["tail", "-n", "3000", file], { timeout: 6000 });
      for (const line of r.out.split("\n")) {
        const m = /^(\S+) - - \[([^\]]+)\] "(?:[A-Z]+ )?([^" ]*)[^"]*" (\d{3})/.exec(line);
        if (!m) continue;
        const t = parseLogTime(m[2]);
        if (!Number.isFinite(t) || t < since) continue;
        const ip = m[1];
        let b = buckets.get(ip);
        if (!b) {
          b = { ip, hits: 0, lastSeen: 0, lastPath: "", sources: new Set(), bad: 0 };
          buckets.set(ip, b);
        }
        b.hits += 1;
        b.lastSeen = Math.max(b.lastSeen, t);
        if (t >= b.lastSeen) b.lastPath = m[3] || "/";
        b.sources.add(source);
        if (Number(m[4]) >= 400) b.bad += 1;
      }
    }),
  );

  return Array.from(buckets.values())
    .map((b) => ({
      ip: b.ip,
      hits: b.hits,
      lastSeen: new Date(b.lastSeen).toISOString(),
      lastPath: b.lastPath,
      sources: Array.from(b.sources),
      bad: b.bad,
    }))
    .sort((a, b) => b.hits - a.hits);
}

/* ---------------- 白名单命令 ---------------- */
function buildCommand(action, params) {
  switch (action) {
    /* —— 服务器 —— */
    case "status": return { argv: ["systemctl", "is-active", ...SERVICES], label: "服务状态" };
    case "disk": return { argv: ["df", "-h"], label: "磁盘" };
    case "memory": return { argv: ["free", "-m"], label: "内存" };
    case "cpu": return { argv: ["nproc"], label: "CPU 核数" };
    case "uptime": return { argv: ["uptime"], label: "负载与运行时长" };
    case "sysinfo": return { argv: ["uname", "-a"], label: "内核信息" };
    case "ports": return { argv: ["ss", "-tlnp"], label: "监听端口" };
    case "processes": return { argv: ["ps", "-eo", "pid,pcpu,pmem,etimes,comm", "--sort=-pcpu"], label: "进程 Top", limit: 20 };
    case "journal": {
      const n = Math.max(1, Math.min(200, Number(params.lines) || 60));
      return { argv: ["journalctl", "-n", String(n), "--no-pager"], label: `系统日志 ${n} 行` };
    }
    case "nginx-logs": {
      const which = params.which === "error" ? "error" : "access";
      const n = Math.max(1, Math.min(300, Number(params.lines) || 80));
      return { argv: ["tail", "-n", String(n), `/var/log/nginx/${which}.log`], label: `nginx ${which} 日志` };
    }
    case "firewall":
      return { argv: ["/bin/bash", "-lc", "(firewall-cmd --state 2>&1 || true); echo '--- nft ---'; nft list ruleset 2>/dev/null | head -40 || true; echo '--- iptables ---'; iptables -S 2>/dev/null | head -40 || true"], label: "防火墙规则" };
    case "disk-top":
      return { argv: ["/bin/bash", "-lc", "du -xh --max-depth=1 / 2>/dev/null | sort -hr | head -15"], label: "磁盘占用 Top" };
    case "updates":
      return { argv: ["/bin/bash", "-lc", "dnf -q check-update 2>&1 | head -40; echo EXIT:$?"], label: "系统更新检查" };
    case "timers":
      return { argv: ["systemctl", "list-timers", "--all", "--no-pager"], label: "定时器" };
    case "cron":
      return { argv: ["/bin/bash", "-lc", "echo '--- root crontab ---'; crontab -l 2>&1 | head -20; echo '--- /etc/crontab ---'; tail -20 /etc/crontab 2>/dev/null; echo '--- /etc/cron.d ---'; ls /etc/cron.d 2>/dev/null"], label: "定时任务" };
    case "logins":
      return { argv: ["last", "-n", "15", "-w"], label: "最近登录" };
    /* —— 云染 —— */
    case "app-status": return { argv: ["systemctl", "show", "-p", "ActiveState", "-p", "SubState", "-p", "NRestarts", "-p", "ExecMainStartTimestamp", "yunran"], label: "应用状态" };
    case "app-logs": {
      const n = Math.max(1, Math.min(200, Number(params.lines) || 80));
      return { argv: ["journalctl", "-u", "yunran", "-n", String(n), "--no-pager"], label: "应用日志" };
    }
    case "app-restart": return { argv: ["systemctl", "restart", "yunran"], label: "重启应用" };
    case "app-test": return { argv: ["npm", "test"], label: "运行测试", long: true, timeout: 300_000 };
    case "app-build": return { argv: ["/bin/bash", "-lc", "cd /srv/yunran && ./scripts/gate-safe.sh && npm run build && systemctl restart yunran"], label: "构建并重启", long: true, timeout: 600_000 };
    case "app-backup": {
      const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
      return { argv: ["sqlite3", DB, `.backup /root/yunran-${stamp}.db`], label: "备份数据库" };
    }
    /* —— DeepSeek Harness —— */
    case "dsh-status": return { argv: ["systemctl", "show", "-p", "ActiveState", "-p", "SubState", "-p", "NRestarts", "dsh-web"], label: "DSH 状态" };
    case "dsh-logs": {
      const n = Math.max(1, Math.min(200, Number(params.lines) || 80));
      return { argv: ["journalctl", "-u", "dsh-web", "-n", String(n), "--no-pager"], label: "DSH 日志" };
    }
    case "dsh-restart": return { argv: ["systemctl", "restart", "dsh-web"], label: "重启 DSH" };
    /* —— nginx —— */
    case "nginx-test": return { argv: ["nginx", "-t"], label: "nginx 校验" };
    case "nginx-reload": return { argv: ["systemctl", "reload", "nginx"], label: "重载 nginx" };
    /* —— 通用服务 —— */
    case "restart": {
      const svc = String(params.service || "");
      if (!APP_SERVICES.has(svc)) return null;
      return { argv: ["systemctl", "restart", svc], label: `重启 ${svc}`, long: svc === "yunran" };
    }
    /* —— 服务启停（强制停止 / 强制重启） —— */
    case "svc-control": {
      const svc = String(params.service || "");
      const op = String(params.op || "");
      if (!MANAGE_SERVICES.has(svc)) return null;
      // svc 已过白名单校验，拼进命令不会引入注入
      const table = {
        start: ["systemctl", "start", svc],
        stop: ["systemctl", "stop", svc],
        restart: ["systemctl", "restart", svc],
        "force-stop": ["/bin/bash", "-lc", `systemctl kill -s SIGKILL ${svc} 2>/dev/null || true; systemctl stop ${svc} 2>/dev/null || true; for i in 1 2 3; do systemctl is-active --quiet ${svc} || break; sleep 1; systemctl stop ${svc} 2>/dev/null || true; done; echo -n "${svc} => "; systemctl is-active ${svc} || true`],
        "force-restart": ["/bin/bash", "-lc", `systemctl kill -s SIGKILL ${svc} 2>/dev/null || true; sleep 1; systemctl restart ${svc}; sleep 1; echo -n "${svc} => "; systemctl is-active ${svc} || true`],
      };
      const argv = table[op];
      if (!argv) return null;
      const labelMap = { start: "启动", stop: "停止", restart: "重启", "force-stop": "强制停止", "force-restart": "强制重启" };
      return {
        argv,
        label: `${labelMap[op]} ${svc}`,
        long: true,
        timeout: 120_000,
      };
    }
    case "logs": {
      const svc = String(params.service || "");
      if (!SERVICES.includes(svc)) return null;
      const n = Math.max(1, Math.min(200, Number(params.lines) || 60));
      return { argv: ["journalctl", "-u", svc, "-n", String(n), "--no-pager"], label: `${svc} 日志` };
    }
    default: return null;
  }
}

/* ---------------- 任务 ---------------- */
const jobs = new Map();
const JOB_KEEP = 20;

function startJob(action, cmd, meta) {
  const id = crypto.randomBytes(8).toString("hex");
  const job = { id, action, label: cmd.label, status: "running", output: "", startedAt: new Date().toISOString(), endedAt: null, code: null, by: meta.user, ip: meta.ip };
  jobs.set(id, job);
  while (jobs.size > JOB_KEEP) jobs.delete(jobs.keys().next().value);
  execFile(
    cmd.argv[0],
    cmd.argv.slice(1),
    { cwd: cmd.cwd || "/srv/yunran", timeout: cmd.timeout || 20_000, maxBuffer: 8 * 1024 * 1024 },
    (err, stdout, stderr) => {
      let text = `${stdout || ""}${stderr ? `\n[stderr]\n${stderr}` : ""}`.trim();
      if (cmd.limit) text = text.split("\n").slice(0, cmd.limit).join("\n");
      job.output = text.slice(0, MAX_OUTPUT) + (text.length > MAX_OUTPUT ? "\n…（截断）" : "");
      job.code = err && typeof err.code === "number" ? err.code : 0;
      job.status = job.code === 0 ? "done" : "failed";
      job.endedAt = new Date().toISOString();
      audit({ user: meta.user, ip: meta.ip, action, jobId: id, code: job.code, status: job.status });
    },
  );
  return job;
}

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;
  const ip = clientIp(req);
  const method = req.method || "GET";

  if (!p.startsWith("/admin/api/")) return json(res, 404, { error: "not found" });
  const route = p.slice("/admin/api/".length);

  // 防套壳 / 允许名单：所有 API 一律先过
  const guard = guardIp(req);
  if (!guard.ok) {
    audit({ user: "-", ip: guard.ip, action: "ip-block", status: guard.reason, path: p });
    return json(res, 403, { error: "来源 IP 校验未通过", reason: guard.reason });
  }

  /* 登录 */
  if (route === "login" && method === "POST") {
    const fails = readFails();
    const fail = fails[ip];
    // 封禁只挡登录本身，且给出可读的剩余时间与带外解封途径
    if (banActive(fail)) {
      const leftMin = Math.max(1, Math.ceil((fail.bannedUntil - Date.now()) / 60000));
      audit({ user: "-", ip, action: "login", status: "banned" });
      return json(res, 429, {
        error: `该来源 IP 因连续登录失败被临时封禁，约 ${leftMin} 分钟后自动解除；也可在「安全态势」里一键解封`,
        retryAfterMin: leftMin,
      });
    }
    if (fail && fail.count >= LOGIN_MAX_FAILS && Date.now() - fail.first < LOGIN_WINDOW_MS)
      return json(res, 429, { error: "尝试过多，请 10 分钟后再试" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const cred = loadCredentials();
    const ok = String(body.user || "").trim().toLowerCase() === String(cred.user || "").toLowerCase() && verifyPassword(String(body.pass || ""), cred);
    if (!ok) {
      const rec = fails[ip] || { count: 0, first: Date.now() };
      if (Date.now() - rec.first > LOGIN_WINDOW_MS) { rec.count = 0; rec.first = Date.now(); }
      rec.count += 1;
      if (rec.count >= LOGIN_MAX_FAILS) rec.bannedUntil = Date.now() + 60 * 60 * 1000;
      fails[ip] = rec;
      writeFails(fails);
      audit({ user: String(body.user || ""), ip, action: "login", status: "fail" });
      await new Promise((r) => setTimeout(r, 300));
      return json(res, 401, { error: "账号或密码错误" });
    }
    const after = readFails(); delete after[ip]; writeFails(after);
    const token = crypto.randomBytes(32).toString("hex");
    const csrf = crypto.randomBytes(24).toString("hex");
    sessions.set(token, { user: cred.user, exp: Date.now() + SESSION_TTL_MS, hardExp: Date.now() + SESSION_TTL_MS, lastSeen: Date.now(), csrf, ua: uaHash(req), ip, loginAt: Date.now() });
    audit({ user: cred.user, ip, action: "login", status: "ok" });
    return json(res, 200, { ok: true, user: cred.user, csrf }, {
      "Set-Cookie": `yc_sess=${token}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=1800`,
    });
  }

  const session = currentSession(req);
  if (!session) return json(res, 401, { error: "未登录或会话已过期" });

  /* ---- 运维中心：独立模块分发（不改动下方任何既有路由） ---- */
  if (route.startsWith("ops/")) {
    if (!opsModule) return json(res, 503, { error: "运维中心模块未加载" });
    const opsAction = route.slice(4);
    let opsParams = {};
    if (method === "POST") {
      if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
      try { opsParams = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    } else {
      opsParams = Object.fromEntries(url.searchParams.entries());
    }
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "方法不支持" });
    try {
      const result = await opsModule.handle(opsAction, opsParams, {
        sqliteJson, sqlExec, qs, audit, run,
        user: session.user, ip,
        auditLog: AUDIT_LOG,
        auditTail: (n) => {
          try {
            const text = fs.readFileSync(AUDIT_LOG, "utf8").trimEnd();
            return text ? text.split("\n").slice(-n) : [];
          } catch { return []; }
        },
      });
      if (result === null) return json(res, 404, { error: "未知的运维操作" });
      return json(res, result && result.ok === false ? 400 : 200, result);
    } catch (e) {
      audit({ user: session.user, ip, action: "ops:" + opsAction, status: "error", detail: String(e.message || e).slice(0, 200) });
      return json(res, 500, { error: "运维操作失败：" + String(e.message || e) });
    }
  }

  if (route === "session" && method === "GET")
    return json(res, 200, { user: session.user, csrf: session.csrf, expiresAt: session.exp });

  if (route === "logout" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    sessions.delete(session.token);
    audit({ user: session.user, ip, action: "logout", status: "ok" });
    return json(res, 200, { ok: true }, {
      "Set-Cookie": "yc_sess=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
    });
  }

  /* 总览（一次拉全，前端只轮询这一个；1.5s 缓存防止多标签重复打子进程） */
  if (route === "overview" && method === "GET") {
    const nowMs = Date.now();
    if (overviewCache.data && nowMs - overviewCache.at < 1500) {
      return json(res, 200, overviewCache.data);
    }
    const [services, build, db, disk, sysinfo] = await Promise.all([
      servicesMap(), buildInfo(), dbCounts(),
      run(["df", "-h", "/"]), run(["uname", "-r"]),
    ]);
    const diskLine = disk.out.split("\n")[1]?.trim().split(/\s+/) ?? [];
    overviewCache = { at: nowMs, data: {
      at: new Date().toISOString(),
      host: fs.readFileSync("/etc/hostname", "utf8").trim(),
      kernel: sysinfo.out,
      uptimeSec: parseUptime(),
      load: parseLoad(),
      mem: parseMem(),
      disk: { size: diskLine[1] || "", used: diskLine[2] || "", usePercent: diskLine[4] || "" },
      services, build, db,
    } };
    return json(res, 200, overviewCache.data);
  }

  /* 在线名单：管理员会话 + 云染登录会话 + 各端口在线 IP */
  if (route === "online" && method === "GET") {
    const windowSec = Math.max(10, Math.min(900, Number(url.searchParams.get("window")) || 120));
    const [ips, appSessions] = await Promise.all([
      scanAccessLogs(windowSec),
      sqliteJson(
        `SELECT u.username, u.role, u.status, s.scope, s.ip, s.created_at, s.last_seen, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE datetime(s.expires_at) > datetime('now')
         ORDER BY COALESCE(s.last_seen, s.created_at) DESC LIMIT 100;`,
      ),
    ]);
    const admins = Array.from(sessions.entries()).map(([token, v]) => ({
      user: v.user,
      ip: v.ip || "?",
      since: new Date(v.loginAt || Date.now()).toISOString(),
      expiresAt: new Date(v.exp).toISOString(),
      tokenTail: token.slice(-6),
    }));
    // 同一用户可能有多条有效会话，列表按用户名去重（保留最近一条），另给出总数
    const seen = new Map();
    for (const row of appSessions) {
      const name = String(row.username || "");
      if (!seen.has(name)) seen.set(name, row);
    }
    const uniqueSessions = Array.from(seen.values()).map((row) => ({
      ...row,
      lastSeen: row.last_seen || row.created_at,
      online: Date.parse(row.last_seen || row.created_at) > Date.now() - 5 * 60_000,
    }));
    // scope='admin' 或 role='admin' 都算后台身份；其余为游客。
    // 去重键是用户名，一个人同时持有两种会话时优先归入管理员栏。
    const isAdminRow = (r) => r.role === "admin" || r.scope === "admin";
    const uniqueByName = new Map();
    for (const row of uniqueSessions) {
      const name = String(row.username || "");
      const prev = uniqueByName.get(name);
      if (!prev || (isAdminRow(row) && !isAdminRow(prev))) uniqueByName.set(name, row);
    }
    const grouped = Array.from(uniqueByName.values());
    const appAdminSessions = grouped.filter(isAdminRow);
    const appGuestSessions = grouped.filter((r) => !isAdminRow(r));
    return json(res, 200, {
      at: new Date().toISOString(),
      windowSec,
      admins,
      appSessions: grouped,
      appAdminSessions,
      appGuestSessions,
      appSessionCount: appSessions.length,
      appUserCount: grouped.length,
      appAdminCount: appAdminSessions.length,
      appGuestCount: appGuestSessions.length,
      ips,
      appIps: ips.filter((x) => x.sources.includes("appHttps") || x.sources.includes("appHttp")),
      consoleIps: ips.filter((x) => x.sources.includes("console")),
      landingIps: ips.filter((x) => x.sources.includes("landing")),
      dshIps: ips.filter((x) => x.sources.includes("dsh")),
    });
  }

  /* 云染：用户列表 */
  if (route === "users" && method === "GET") {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
    const rows = await sqliteJson(
      `SELECT u.id, u.username, u.display_name, u.badge, u.role, u.status, u.created_at,
              (SELECT COUNT(*) FROM published_works p WHERE p.user_id = u.id) AS works,
              (SELECT MAX(COALESCE(s.last_seen, s.created_at)) FROM sessions s WHERE s.user_id = u.id) AS last_login
       FROM users u ORDER BY u.created_at DESC LIMIT ${limit};`,
    );
    audit({ user: session.user, ip, action: "users", status: "ok" });
    return json(res, 200, { items: rows });
  }

  /* 云染：活动日志（注册 / 登录会话 / 发布 / 点赞 / 评论） */
  if (route === "activity" && method === "GET") {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 40));
    const [regs, sess, works, likes, comments] = await Promise.all([
      sqliteJson(`SELECT created_at AS at, '注册' AS kind, username AS who FROM users ORDER BY created_at DESC LIMIT ${limit};`),
      sqliteJson(`SELECT s.created_at AS at, '登录' AS kind, u.username AS who FROM sessions s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT ${limit};`),
      sqliteJson(`SELECT w.created_at AS at, '发布' AS kind, u.username AS who, w.title AS detail FROM published_works w JOIN users u ON u.id=w.user_id ORDER BY w.created_at DESC LIMIT ${limit};`),
      sqliteJson(`SELECT l.created_at AS at, '点赞' AS kind, u.username AS who, w.title AS detail FROM likes l JOIN users u ON u.id=l.user_id JOIN published_works w ON w.id=l.work_id ORDER BY l.created_at DESC LIMIT ${limit};`),
      sqliteJson(`SELECT c.created_at AS at, '评论' AS kind, u.username AS who, substr(c.text,1,40) AS detail FROM comments c JOIN users u ON u.id=c.user_id ORDER BY c.created_at DESC LIMIT ${limit};`),
    ]);
    const merged = [...regs, ...sess, ...works, ...likes, ...comments]
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, limit);
    return json(res, 200, { items: merged });
  }

  /* 管理员申请待办：主管在 8444 控制台直接审批 */
  if (route === "admin-apps" && method === "GET") {
    const rows = await sqliteJson(
      `SELECT a.id, a.user_id, a.username, a.ip, a.reason, a.status, a.note,
              a.decided_by, a.decided_at, a.created_at,
              (SELECT COUNT(*) FROM admin_keys k
                WHERE k.app_id = a.id AND k.used_at IS NULL
                  AND datetime(k.expires_at) > datetime('now')) AS key_ready
         FROM admin_applications a
        ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 100;`,
    );
    return json(res, 200, {
      items: rows,
      pending: rows.filter((r) => r.status === "pending").length,
    });
  }

  if (route === "admin-decision" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const id = String(body.id || "");
    const action = String(body.action || "");
    if (!id || !["approve", "reject", "block"].includes(action)) {
      return json(res, 400, { error: "参数不合法" });
    }
    const found = await sqliteJson(
      `SELECT id, user_id, username, ip, status FROM admin_applications WHERE id = ${qs(id)};`,
    );
    const appRow = found[0];
    if (!appRow) return json(res, 404, { error: "申请单不存在" });
    if (appRow.status !== "pending") {
      return json(res, 409, { error: `该申请已处理（当前状态：${appRow.status}）` });
    }

    const nowIso = new Date().toISOString();
    const note = qs(String(body.note || "").slice(0, 200));
    const by = qs(session.user);
    const appId = qs(appRow.id);

    if (action === "reject" || action === "block") {
      const status = action === "block" ? "blocked" : "rejected";
      await sqlExec(
        `UPDATE admin_applications SET status = '${status}', decided_by = ${by}, decided_at = ${qs(nowIso)}, note = ${note}
          WHERE id = ${appId} AND status = 'pending';`,
      );
      if (action === "block") {
        const reason = qs(`管理员申请被主管拉黑（申请单 ${String(appRow.id).slice(0, 8)}）`);
        await sqlExec(
          `INSERT INTO ip_blocklist (ip, reason, source, blocked_by, expires_at, created_at)
            VALUES (${qs(appRow.ip)}, ${reason}, 'manual', ${by}, NULL, ${qs(nowIso)})
            ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, source = excluded.source,
              blocked_by = excluded.blocked_by, expires_at = NULL, created_at = excluded.created_at;`,
        );
        // 拉黑必须同时踢会话，否则对方还能继续用到 Cookie 过期
        await sqlExec(`DELETE FROM sessions WHERE ip = ${qs(appRow.ip)};`);
      }
      audit({ user: session.user, ip, action: "admin-app:" + action, status: "ok", detail: appRow.username });
      return json(res, 200, { ok: true, status });
    }

    // approve：作废旧钥匙 → 签新钥匙 → 标记通过。提权发生在申请人用钥匙激活时。
    const key = makeAdminKey();
    const expiresAt = new Date(Date.now() + 72 * 3_600_000).toISOString();
    await sqlExec(`UPDATE admin_keys SET used_at = ${qs(nowIso)} WHERE user_id = ${qs(appRow.user_id)} AND used_at IS NULL;`);
    await sqlExec(
      `INSERT INTO admin_keys (id, app_id, user_id, key_hash, key_prefix, expires_at, attempts, created_at)
        VALUES (${qs(crypto.randomUUID())}, ${appId}, ${qs(appRow.user_id)}, ${qs(key.hash)},
                ${qs(key.prefix)}, ${qs(expiresAt)}, 0, ${qs(nowIso)});`,
    );
    await sqlExec(
      `UPDATE admin_applications SET status = 'approved', decided_by = ${by}, decided_at = ${qs(nowIso)}, note = ${note}
        WHERE id = ${appId} AND status = 'pending';`,
    );
    audit({ user: session.user, ip, action: "admin-app:approve", status: "ok", detail: appRow.username });
    // 明文密钥只在这里返回一次，前端展示后不再留存
    return json(res, 200, {
      ok: true,
      status: "approved",
      key: { plaintext: key.plaintext, prefix: key.prefix, expiresAt },
    });
  }

  /* 一键拉闸：维护模式开关 */
  if (route === "maintenance" && method === "GET") {
    return json(res, 200, readMaintenance());
  }

  if (route === "maintenance" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const previous = readMaintenance();
    const message =
      typeof body.message === "string" && body.message.trim()
        ? body.message.trim().slice(0, 120)
        : previous.message;
    const state = {
      enabled: Boolean(body.enabled),
      message,
      exempt: previous.exempt,
      updatedAt: new Date().toISOString(),
      by: session.user,
    };
    writeMaintenance(state);
    audit({
      user: session.user,
      ip,
      action: state.enabled ? "maintenance:on" : "maintenance:off",
      status: "ok",
      detail: message,
    });
    return json(res, 200, { ok: true, state });
  }

  /* 强制指定用户下线：删除其全部会话 */
  if (route === "users/logout" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const id = String(body.userId || "");
    if (!id) return json(res, 400, { error: "缺少用户 id" });
    const found = await sqliteJson(`SELECT id, username FROM users WHERE id = ${qs(id)};`);
    const target = found[0];
    if (!target) return json(res, 404, { error: "用户不存在" });
    if (isProtectedUser(target.username))
      return json(res, 403, { error: "超管账号不能被强制下线" });
    const removed = await sqlExec(`DELETE FROM sessions WHERE user_id = ${qs(id)};`);
    audit({ user: session.user, ip, action: "users/logout", status: "ok", detail: target.username });
    return json(res, 200, { ok: true, username: target.username, removedSessions: removed.code === 0 });
  }

  /* 删除用户：先关外键级联，再清媒体所有者，避免留下孤儿文件记录 */
  if (route === "users/delete" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const id = String(body.userId || "");
    if (!id) return json(res, 400, { error: "缺少用户 id" });
    const found = await sqliteJson(`SELECT id, username, role FROM users WHERE id = ${qs(id)};`);
    const target = found[0];
    if (!target) return json(res, 404, { error: "用户不存在" });
    if (isProtectedUser(target.username))
      return json(res, 403, { error: "超管账号不能被删除" });
    await sqlExec(
      `PRAGMA foreign_keys = ON;
        DELETE FROM media WHERE owner_id = ${qs(id)};
        DELETE FROM users WHERE id = ${qs(id)};`,
    );
    audit({ user: session.user, ip, action: "users/delete", status: "ok", detail: target.username });
    return json(res, 200, { ok: true, username: target.username });
  }

  /* 安全态势 */
  if (route === "security" && method === "GET") {
    const fails = readFails();
    const blocked = Object.entries(fails).map(([ip, v]) => ({ ip, count: v.count, first: new Date(v.first).toISOString() }));
    let recentBlocks = [];
    try {
      recentBlocks = fs.readFileSync(AUDIT_LOG, "utf8").trim().split("\n")
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((x) => x && x.action === "ip-block")
        .slice(-15).reverse();
    } catch {}
    return json(res, 200, {
      currentIp: ip,
      allowlist: loadAllowlist(),
      banned: Object.entries(fails).filter(([, v]) => v.bannedUntil && v.bannedUntil > Date.now())
        .map(([k, v]) => ({ ip: k, until: new Date(v.bannedUntil).toISOString() })),
      failStore: blocked,
      recentBlocks,
      headers: {
        "X-Real-IP 由 nginx 覆写": true,
        "多跳 X-Forwarded-For 拦截": true,
        "CDN/网关头拦截": true,
        sessionCookie: "HttpOnly; Secure; SameSite=Strict; Path=/admin",
      },
    });
  }

  /* 解封：被封的是登录，只有已登录的人能解 —— 所以必须放在会话校验之后 */
  if (route === "ip-unblock" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const target = String(body.ip || "").trim();
    if (target !== "all" && !/^[0-9a-fA-F:.]+$/.test(target)) return json(res, 400, { error: "IP 格式不合法" });
    const fails = readFails();
    if (target === "all") {
      const n = Object.keys(fails).length;
      writeFails({});
      audit({ user: session.user, ip, action: "ip-unblock", status: "ok", detail: `all(${n})` });
      return json(res, 200, { ok: true, cleared: n, remaining: [] });
    }
    const had = Object.prototype.hasOwnProperty.call(fails, target);
    delete fails[target];
    writeFails(fails);
    audit({ user: session.user, ip, action: "ip-unblock", status: "ok", detail: target });
    return json(res, 200, { ok: true, cleared: had ? 1 : 0, remaining: Object.keys(fails) });
  }

  /* 允许名单管理（需 CSRF） */
  if (route === "ip-allow" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const op = String(body.op || "");
    const list = loadAllowlist();
    if (op === "add") {
      const target = String(body.ip || ip).trim();
      if (!/^[0-9a-fA-F:.]+(\/\d{1,2})?$/.test(target)) return json(res, 400, { error: "IP 格式不合法" });
      if (!list.includes(target)) list.push(target);
    } else if (op === "clear") {
      list.length = 0;
    } else if (op === "remove") {
      const target = String(body.ip || "").trim();
      const i = list.indexOf(target);
      if (i >= 0) list.splice(i, 1);
    } else {
      return json(res, 400, { error: "不支持的操作" });
    }
    try {
      fs.writeFileSync("/etc/yunran-console/allowlist.json", JSON.stringify({ allow: list }, null, 2));
      fs.chmodSync("/etc/yunran-console/allowlist.json", 0o600);
    } catch (e) {
      return json(res, 500, { error: "写入允许名单失败" });
    }
    audit({ user: session.user, ip, action: "ip-allow:" + op, status: "ok", detail: list.join(",") });
    return json(res, 200, { ok: true, allowlist: list });
  }

  /* 审计 */
  if (route === "audit" && method === "GET") {
    const n = Math.max(1, Math.min(200, Number(url.searchParams.get("n")) || 60));
    let lines = [];
    try { lines = fs.readFileSync(AUDIT_LOG, "utf8").trim().split("\n").slice(-n).reverse(); } catch {}
    return json(res, 200, { items: lines });
  }

  /* 任务查询 */
  if (route === "job" && method === "GET") {
    const job = jobs.get(url.searchParams.get("id") || "");
    return job ? json(res, 200, job) : json(res, 404, { error: "任务不存在" });
  }

  /* 执行 */
  if (route === "exec" && method === "POST") {
    if (req.headers["x-csrf"] !== session.csrf) return json(res, 403, { error: "CSRF 校验失败" });
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: "请求体不合法" }); }
    const action = String(body.action || "");
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const cmd = buildCommand(action, params);
    if (!cmd) {
      audit({ user: session.user, ip, action, status: "rejected" });
      return json(res, 400, { error: "不支持的操作" });
    }
    const meta = { user: session.user, ip };
    const job = startJob(action, cmd, meta);
    if (cmd.long) return json(res, 202, { jobId: job.id, label: cmd.label });
    const t0 = Date.now();
    while (job.status === "running" && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 120));
    return json(res, 200, { status: job.status, label: job.label, output: job.output, code: job.code, jobId: job.id });
  }

  json(res, 404, { error: "not found" });
});

server.listen(PORT, BIND, () => console.log(`[yunran-console] v2 on http://${BIND}:${PORT}/admin/api/`));
