# 运维控制台（ops-console）

整机视角的服务器管理控制台：一个 Node 进程（零依赖）+ 一个单文件前端 + nginx 反代。

## 功能

| 分区 | 能力 |
|---|---|
| 服务器总览 | 主机/内核/运行时长/负载/内存/磁盘、服务矩阵、构建号、数据库计数 |
| 服务器日志 | 系统 journal、nginx access/error、按服务查看 |
| 云染千纹 | 应用状态/日志/重启/构建/测试/备份、用户列表、用户活动时间线 |
| DeepSeek | DSH 状态/日志/重启、nginx 校验/重载 |
| 在线名单 | 管理员会话、应用在线用户、用户端在线 IP、控制台 IP、门户/DSH IP（窗口 1/2/5/15 分钟） |
| 审计日志 | 登录/执行/拒绝/ip-block 全量记录 |

- 每 **2 秒** 同步数据（只拉 JSON 更新 DOM，不重载页面）
- 长任务（构建/测试）提交为 job，前端轮询进度

## 部署

```bash
# 1. 凭据（scrypt，不存明文）
node -e '
const c=require("crypto"),fs=require("fs");
const salt=c.randomBytes(16), pass=process.argv[1];
const hash=c.scryptSync(pass,salt,64,{N:16384,r:8,p:1});
fs.mkdirSync("/etc/yunran-console",{recursive:true});
fs.writeFileSync("/etc/yunran-console/credentials.json",
  JSON.stringify({user:"admin",salt:salt.toString("hex"),hash:hash.toString("hex"),N:16384,r:8,p:1},null,2));
fs.chmodSync("/etc/yunran-console/credentials.json",0o600);
' 'your-password'

# 2. 文件
install -d /opt/yunran-console /srv/www-admin/admin
cp server.mjs /opt/yunran-console/
cp admin/index.html /srv/www-admin/admin/

# 3. 服务
cp deploy/yunran-console.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now yunran-console

# 4. nginx（TLS 端口 8444）
cp deploy/nginx-8444.conf /etc/nginx/conf.d/60-console-tls.conf
nginx -t && systemctl reload nginx

# 5. 日志轮转（可选）
cp deploy/logrotate.conf /etc/logrotate.d/yunran-console
```

访问 `https://<your-host>:8444/admin/`。

## 安全模型

| 维度 | 做法 |
|---|---|
| 监听 | 只绑 `127.0.0.1:8092`，外部仅经 nginx TLS |
| 密码 | scrypt(N=16384,r=8,p=1)，16B salt，64B hash，文件 0600 |
| 会话 | 32B 随机 token，`HttpOnly; Secure; SameSite=Strict; Path=/admin`，绑定 UA，30 分钟滑动过期 |
| CSRF | 登录下发 token，写操作必须带 `X-CSRF` 头 |
| 限流 | nginx：登录 6 次/分，其它 120 次/分；应用层 5 次失败封 1 小时（持久化） |
| 防套壳 | 只认 nginx 覆写的 `X-Real-IP`；拒绝多跳 XFF、XFF 不一致、CDN/代理头 |
| IP 名单 | `/etc/yunran-console/allowlist.json`，支持 CIDR；空=放行直连 |
| 命令 | **白名单动作**，全部 `execFile(argv)`，不拼 shell；未知动作 400 并审计 |
| 审计 | `/var/log/yunran-console/audit.log`（JSONL） |

## 白名单动作

```
status disk memory cpu uptime sysinfo ports processes journal nginx-logs logs
restart nginx-test nginx-reload
app-status app-logs app-restart app-test app-build app-backup
dsh-status dsh-logs dsh-restart firewall disk-top updates timers cron logins
```

## API

```
POST /admin/api/login   POST /admin/api/logout     GET /admin/api/session
GET  /admin/api/overview GET /admin/api/users      GET /admin/api/activity
GET  /admin/api/online   GET /admin/api/security   GET /admin/api/audit
POST /admin/api/exec     POST /admin/api/ip-allow  GET /admin/api/job?id=
```

> 部署到自己的机器时，请把动作白名单里引用的路径（`/srv/yunran` 等）改成你的实际路径。
