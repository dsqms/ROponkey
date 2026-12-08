-- 碳迹 · MySQL 表结构（utf8mb4）
-- 用法：在 Navicat 里连接 root 后，右键「运行 SQL 文件」执行本文件即可建库建表。
-- 或者不手动执行：server 启动时会自动建库建表（schema 自动执行）。

CREATE DATABASE IF NOT EXISTS tanji DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE tanji;

-- 用户资料：昵称 / 头像（头像为后端 /uploads 下的图片 URL）
CREATE TABLE IF NOT EXISTS users (
  id            BIGINT       NOT NULL AUTO_INCREMENT,
  openid        VARCHAR(64)  NOT NULL COMMENT '微信 openid；开发模式为 dev_设备号',
  nickname      VARCHAR(32)  NOT NULL DEFAULT '' COMMENT '昵称，最多 12 字',
  avatar_url    VARCHAR(500) NOT NULL DEFAULT '' COMMENT '头像图片地址',
  role          VARCHAR(20)  NOT NULL DEFAULT 'student',
  created_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_login_at DATETIME(3)  NULL,
  updated_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_users_openid (openid)
) ENGINE=InnoDB COMMENT='用户资料';

-- 积分账户：一人一行，余额与累计
CREATE TABLE IF NOT EXISTS accounts (
  id         BIGINT        NOT NULL AUTO_INCREMENT,
  openid     VARCHAR(64)   NOT NULL,
  balance    INT           NOT NULL DEFAULT 0 COMMENT '当前积分余额',
  total_in   INT           NOT NULL DEFAULT 0 COMMENT '累计获得',
  total_out  INT           NOT NULL DEFAULT 0 COMMENT '累计消耗',
  co2        DECIMAL(10,2) NOT NULL DEFAULT 0 COMMENT '累计减排 kgCO2e',
  created_at DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_accounts_openid (openid),
  KEY idx_accounts_balance (balance)
) ENGINE=InnoDB COMMENT='积分账户';

-- 积分流水：每一笔加分 / 扣分的凭证，对账以此为准
CREATE TABLE IF NOT EXISTS points_ledger (
  id         BIGINT        NOT NULL AUTO_INCREMENT,
  openid     VARCHAR(64)   NOT NULL,
  type       ENUM('in','out') NOT NULL COMMENT 'in 入账 / out 消耗',
  amount     INT           NOT NULL,
  title      VARCHAR(100)  NOT NULL,
  co2        DECIMAL(10,2) NOT NULL DEFAULT 0,
  source     VARCHAR(20)   NOT NULL DEFAULT '' COMMENT 'recycle / waste / steps / travel / redeem',
  km         DECIMAL(6,1)  NOT NULL DEFAULT 0 COMMENT '出行里程（仅 travel）',
  created_at DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ledger_openid_time (openid, created_at)
) ENGINE=InnoDB COMMENT='积分流水';

-- 商品 / 券
CREATE TABLE IF NOT EXISTS goods (
  id         INT          NOT NULL AUTO_INCREMENT,
  name       VARCHAR(60)  NOT NULL,
  type       VARCHAR(10)  NOT NULL COMMENT '抵现 / 券 / 实物 / 虚拟',
  points     INT          NOT NULL,
  stock      INT          NOT NULL DEFAULT 0,
  icon       VARCHAR(8)   NOT NULL DEFAULT '🎁',
  `desc`     VARCHAR(120) NOT NULL DEFAULT '',
  offline    TINYINT      NOT NULL DEFAULT 0 COMMENT '1 下架',
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3)  NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB COMMENT='商品与券';

-- 兑换订单（含兑换码）
CREATE TABLE IF NOT EXISTS orders (
  id         BIGINT       NOT NULL AUTO_INCREMENT,
  openid     VARCHAR(64)  NOT NULL,
  code       VARCHAR(16)  NOT NULL COMMENT '8 位兑换码',
  goods_id   INT          NOT NULL,
  goods_name VARCHAR(60)  NOT NULL,
  points     INT          NOT NULL,
  status     ENUM('unused','used') NOT NULL DEFAULT 'unused',
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  used_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_orders_code (code),
  KEY idx_orders_openid (openid, created_at)
) ENGINE=InnoDB COMMENT='兑换订单';

-- 回收单
CREATE TABLE IF NOT EXISTS recycles (
  id           BIGINT        NOT NULL AUTO_INCREMENT,
  openid       VARCHAR(64)   NOT NULL,
  code         VARCHAR(6)    NOT NULL COMMENT '6 位单码，全局唯一',
  cat          VARCHAR(20)   NOT NULL,
  cat_name     VARCHAR(30)   NOT NULL,
  declared_kg  DECIMAL(6,2)  NOT NULL,
  actual_kg    DECIMAL(6,2)  NOT NULL DEFAULT 0,
  co2          DECIMAL(10,2) NOT NULL DEFAULT 0,
  pts          INT           NOT NULL DEFAULT 0,
  diff         DECIMAL(3,1)  NOT NULL DEFAULT 1.0,
  photo        VARCHAR(500)  NOT NULL DEFAULT '',
  note         VARCHAR(200)  NOT NULL DEFAULT '',
  status       VARCHAR(20)   NOT NULL COMMENT 'pending_verify / pending_audit / done / rejected',
  status_text  VARCHAR(30)   NOT NULL DEFAULT '',
  reject_reason VARCHAR(200) NOT NULL DEFAULT '',
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  verified_by  VARCHAR(64)   NOT NULL DEFAULT '',
  verified_at  DATETIME(3)   NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_recycles_code (code),
  KEY idx_recycles_openid_time (openid, created_at),
  KEY idx_recycles_status (status)
) ENGINE=InnoDB COMMENT='旧物回收单';

-- 每日步数（一人一天一行，幂等）
CREATE TABLE IF NOT EXISTS steps_daily (
  id         BIGINT      NOT NULL AUTO_INCREMENT,
  openid     VARCHAR(64) NOT NULL,
  day        DATE        NOT NULL,
  steps      INT         NOT NULL DEFAULT 0,
  pts        INT         NOT NULL DEFAULT 0,
  synced_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_steps_openid_day (openid, day)
) ENGINE=InnoDB COMMENT='微信步数每日结算';

-- 工作人员白名单：回收点 / 商户 / 运营
CREATE TABLE IF NOT EXISTS staff (
  id         BIGINT      NOT NULL AUTO_INCREMENT,
  openid     VARCHAR(64) NOT NULL,
  name       VARCHAR(30) NOT NULL DEFAULT '',
  role       VARCHAR(20) NOT NULL DEFAULT 'station' COMMENT 'station 回收点 / merchant 商户 / ops 运营 / admin 管理员',
  active     TINYINT     NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_staff_openid (openid)
) ENGINE=InnoDB COMMENT='工作人员白名单';

-- 登录会话：token → openid + session_key（解密微信步数用）
CREATE TABLE IF NOT EXISTS sessions (
  token       VARCHAR(64) NOT NULL,
  openid      VARCHAR(64) NOT NULL,
  session_key VARCHAR(200) NOT NULL DEFAULT '',
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (token),
  KEY idx_sessions_openid (openid)
) ENGINE=InnoDB COMMENT='登录会话';

-- 初始商品不在这里写：由 db.js 的 ensureSchema() 在 goods 为空时写入 5 条种子（单一来源，避免两处不一致）
