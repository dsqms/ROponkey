# 云染千纹 · 开源子集

本仓库公开「云染千纹」平台中**可独立复用**的部分内容，另外也收录几个独立小项目：

| 目录 | 内容 | 语言/形态 |
|---|---|---|
| [`ops-console/`](ops-console/) | **运维控制台**：整机状态、日志、云染用户/活动、在线 IP、白名单命令执行、审计 | Node.js（零依赖）+ 单文件前端 |
| [`portal-8445/`](portal-8445/) | **主站门户（8445）**：门户页 HTML 与美术字体资源 | 静态 HTML + woff2 字体 |
| [`algorithms/`](algorithms/) | **渲染与版式算法**：扫描件 UV 重投影、三层构图合成、程序化纹样、版式求解/评分/闸门 | TypeScript |
| [`art/`](art/) | **美术资源**：纹样背景图、摄影素材、开源字体（含许可证说明） | 图片 / 字体 |
| [`carbon-miniprogram/`](carbon-miniprogram/) | **碳迹**：校园碳积分与旧物回收闭环小程序——旧物回收、回收点核验发分、积分兑换、商户核销 | 原生小程序 + Node/Express + MySQL |

> 这些代码来自线上运行中的系统，经过裁剪以便独立阅读与复用；不包含业务数据、密钥与用户内容。

## 快速开始

### 1. 运维控制台

```bash
cd ops-console
node server.mjs          # 监听 127.0.0.1:8092
```

需要先准备：

```bash
# 1) 生成 scrypt 凭据（不要写明文）
node -e '
const c=require("crypto"),fs=require("fs");
const salt=c.randomBytes(16), pass=process.argv[1]||"change-me";
const hash=c.scryptSync(pass,salt,64,{N:16384,r:8,p:1});
fs.mkdirSync("/etc/yunran-console",{recursive:true});
fs.writeFileSync("/etc/yunran-console/credentials.json",
  JSON.stringify({user:"admin",salt:salt.toString("hex"),hash:hash.toString("hex"),N:16384,r:8,p:1},null,2));
fs.chmodSync("/etc/yunran-console/credentials.json",0o600);
' '你的密码'

# 2) IP 允许名单（可选；空数组=放行所有直连 IP）
echo '{"allow":[]}' > /etc/yunran-console/allowlist.json && chmod 600 /etc/yunran-console/allowlist.json
```

完整部署（systemd + nginx 8444 TLS）见 [`ops-console/README.md`](ops-console/README.md)。

### 2. 算法

`algorithms/` 是 TypeScript 源文件，依赖 `three`（仅 `uv-reproject.ts` 用到）与宿主项目的类型定义：

```bash
npm i three
```

- `render/uv-reproject.ts` —— 扫描件 UV 重投影（把「图集式」UV 还原成连续柱面展开）
- `render/placement-composer.ts` —— 三层构图合成（底纹 / 主纹样 / 点缀）
- `render/pattern-canvas.ts` —— 程序化扎染纹样渲染（Canvas 2D，三处复用）
- `placement/engine.ts` / `score.ts` / `best.ts` / `gate.ts` —— 版式求解、构图评分、best-of-N、质量闸门

算法原理与实测数据见 [`docs/algorithms.md`](docs/algorithms.md)。

### 3. 门户与美术

`portal-8445/index.html` 是纯静态页，配合 `portal-8445/fonts/` 直接部署即可：

```bash
python3 -m http.server 8080 -d portal-8445
```

`art/` 下为纹样背景、摄影素材与字体，字体许可见 [`art/NOTICE-fonts.md`](art/NOTICE-fonts.md)。

### 4. 碳迹小程序

```bash
cd carbon-miniprogram/server
cp .env.example .env            # 改成你自己的 MySQL 密码
npm install
node index.js                   # 首启自动建库 tanji、9 张表、5 条种子商品
curl http://127.0.0.1:3000/health
```

后端起来后，用微信开发者工具导入 `carbon-miniprogram/` 目录即可运行（记得勾「不校验合法域名」）。
完整说明、积分规则与已知限制见 [`carbon-miniprogram/README.md`](carbon-miniprogram/README.md)，
接口清单见 [`carbon-miniprogram/docs/接口文档.md`](carbon-miniprogram/docs/接口文档.md)。

## 许可

- **代码**（`ops-console/`、`algorithms/`）：[MIT](LICENSE) © 2026 usmmc
- **字体**：各自遵循上游开源许可（OFL-1.1），见 `art/NOTICE-fonts.md`
- **图片/纹样**：随仓库以 CC BY 4.0 提供（如用于商业产品，请自行确认素材来源）
- 仓库内**不含**任何服务器密钥、用户数据或第三方私有 API 凭据

## 安全提示

运维控制台具备服务器命令执行能力，部署时请务必：

1. 只监听 `127.0.0.1`，通过 nginx 的 TLS 端口反代；
2. 使用 scrypt 哈希存储口令，不要把明文写进任何文件；
3. 开启 IP 允许名单，把访问面收窄到自己的出口 IP；
4. 保留审计日志（每次登录/执行/拒绝都会记录）。

## 致谢

- 字体：LXGW WenKai、Noto Serif SC、Ma Shan Zheng、Cormorant Garamond、Cinzel、JetBrains Mono（均为 OFL）
- 三维：three.js / @react-three/fiber 生态
