# 碳迹 · 后端服务（tanji-server）

小程序 → Node(Express) → MySQL 8。与云开发版并行，作为主数据通道。

## 1. 启动

```bash
# 1) 填密码：编辑 .env，把 DB_PASSWORD= 后面改成 MySQL root 密码
# 2) 自检（只需连库成功即可）
node check-db.js
# 3) 启动（首次启动自动建库 tanji、建表、写入种子商品）
node index.js
# 4) 健康检查
curl http://127.0.0.1:3000/health
```

`.env` 字段：

| 键 | 说明 |
|---|---|
| DB_HOST / DB_PORT | 默认 127.0.0.1:3306 |
| DB_USER / DB_PASSWORD | MySQL 账号，root 需 `allowPublicKeyRetrieval`（已内置） |
| DB_NAME | 默认 `tanji` |
| PORT | 默认 3000 |
| WX_APPID / WX_SECRET | **留空 = 开发模式** |

## 2. 开发模式 vs 正式模式

| | 开发模式（无 AppID） | 正式模式 |
|---|---|---|
| openid | `dev_<设备号>` | 微信 code2session 换取 |
| 管理权限 | 登录即自动成为 staff `ops` | 需在 `staff` 表手工加白名单 |
| 步数来源 | 客户端弹窗手输 `devSteps` | `wx.getWeRunData` 用 session_key AES 解密 |

## 3. 数据表（schema.sql）

| 表 | 用途 |
|---|---|
| users | openid、昵称、头像 |
| accounts | 积分余额 / 累计获得 / 累计支出 |
| points_ledger | 积分流水（每笔发分/扣分一行，事务写入） |
| goods | 商品 / 券（积分价、库存、上下架） |
| orders | 兑换订单 + 8 位核销码 |
| recycles | 回收单（待审 / 通过 / 驳回） |
| steps_daily | 每日步数结算，(openid, day) 唯一，幂等 |
| staff | 运营白名单：station / merchant / ops / admin |
| sessions | 登录令牌（Bearer token） |

## 4. 接口

统一 `POST /api/:name`，除 `login` 外都要 `Authorization: Bearer <token>`；401 时小程序端自动重登重试。

`login` `getHome` `getProfile` `updateProfile` `uploadAvatar` `syncSteps`
`listGoods` `manageGoods` `submitRecycle` `verifyRecycle` `auditRecycle` `redeem` `verifyCode`

## 5. 小程序端对接

`app.js`：`backend: 'http'`；模拟器用 `baseUrl`（127.0.0.1），真机用 `baseUrlPhone`（填电脑局域网 IP）。
开发者工具需勾选「不校验合法域名」。上线前：填 AppID/Secret、HTTPS 域名、关闭开发模式自动 staff。
