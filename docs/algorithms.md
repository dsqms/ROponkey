# 算法说明

四个子系统，都是线上系统里跑过的实现，按依赖从底层到上层排列。

---

## 1. 扫描件 UV 重投影（`algorithms/render/uv-reproject.ts`）

### 问题
摄影测量（photogrammetry）导出的 GLB，原生 UV 是**图集式**：成百上千个小面片各自塞进 0–1 的方块，
每片朝向、缩放都不同。直接按这种 UV 铺一张完整纹样，花纹会被切成上千块碎片、各转各的角度。

而站内整条链路（涂鸦画布、AI 纹样、程序化纹样、卡片页）都假设 UV 是**一次连续柱面展开**：
`v` 随高度连续，`u` 绕一圈、只在背面接缝处跳变。

### 做法
按几何重新计算 UV，输出与「离线构建脚本」一致的展开方式：

| 概念 | 公式 |
|---|---|
| 周长 | `C = π·(sizeX + sizeZ)/2` |
| 环数 | `period = max(1, round(C / tileSize))` |
| 经度 | `u = ((atan2(z-cz, x-cx) + π) / 2π) · period` |
| 纬度 | `v = (y - minY) / tileSize` |

要点：
- 极坐标中心用**包围盒中心**，不是角点（用角点会只扫 1.75 个周期，条纹错位）
- 条带检测用 `max(size, 1e-4)`，不要补成 1（否则平面被误判成圆筒，条带分支永不触发）
- 接缝不复制顶点，靠 `period` 取整保证无缝
- 结果做 LRU 缓存（key 含 `tileSize`/`aspect`）

### 导出
`boundsOfBox` / `projectVertexUv` / `reprojectGeometry` / `reprojectedGeometry` / `tilesForDensity`（`0.9/(0.6+0.4·d)`）

---

## 2. 三层构图合成（`algorithms/render/placement-composer.ts`）

把一张版式拆成三层，分别计算再合成：

1. **baseWash**（底纹，4 种）：整片浸染的明度底
2. **motif**（主纹样 + 回声）：hero 实例 + 跨缝副本
3. **accent**（点缀）：shibori / crackle / none

职责：
- 21 个语义锚点 UV → canvas 坐标（`worldAspect` 影响椭圆长短轴）
- 明度键控 + 双色重映射（把灰度纹样映射到染料的两种色相）
- 输出到浏览器 Canvas 或录制桩（`CanvasLike`）

---

## 3. 程序化扎染纹样（`algorithms/render/pattern-canvas.ts`）

Canvas 2D 程序化生成，同一函数服务三个场景，**保证视觉一致**：

1. 局部重绘的底图与「新纹样」层
2. 3D 模型的贴图（`CanvasTexture`）
3. 无 WebGL / 未配置图像模型时的降级预览

配套模块：
- `crackle.ts` —— 冰裂纹（夹缬）笔画生成
- `embroidery.ts` —— 刺绣针脚绘制
- `cloth-paint.ts` —— 布料涂鸦拾取与笔刷
- `albedo.ts` —— 布料反照率（indigo 等）
- `garment-shot.ts` —— 成品卡片截图
- `motif-drag.ts` / `motif-preview.ts` —— 纹样拖放与预览
- `use-composed-canvas.ts` —— React hook 封装

---

## 4. 版式求解 / 评分 / 闸门（`algorithms/placement/`）

### 4.1 `engine.ts` —— 本地版式求解器
给定 `seed / 载体族 / 素材列表`，产出**可复现**的一组实例。
碰撞、接缝、安全区**不重写**，直接复用 `normalizePlacementV4`，保证求解器输出与预设/模型输出走同一套约束。

### 4.2 `score.ts` —— 构图质量评分（proxy score）
把"构图好坏"拆成六个可计算量，加权成 0–100：

| 量 | 含义 | 取向 |
|---|---|---|
| `coverage` | 纹样覆盖比例 | 带状最优（太空单调、太满拥挤） |
| `overlap` | 实例相互压叠 | 越低越好 |
| `entropy` | 4×4 网格分布熵 | 越高越分散 |
| `scaleVar` | 尺度变异系数 | 适中 |
| `margin` | 离边余量 | 贴边会被裁切 |
| `duplicate` | 重复度 | 越低越好 |

作用：让 `npm test` 能守住构图质量——分数掉了说明改动伤到了构图。

### 4.3 `best.ts` —— best-of-N
单次「求解 + 打分」实测 **0.32ms**（P50，P95 1.2ms），best-of-8 总耗时 **0.78ms**。
所以在线的 best-of-N 优于离线候选库：候选库会与"此刻素材集合/宽高比"失配，还要维护产物。

### 4.4 `gate.ts` —— 版式及格线闸门
链路是「模型出稿 → 模板对齐」，中间没有打分。实测（2026-12-03，4 组同输入）：

| 用例 | LLM 分 | best-of-8 | 差 |
|---|---|---|---|
| dress / 3 素材 / 0.55 | 96.25 | 97.43 | −1.18 |
| dress / 6 素材 / 0.30 | 88.18 | 97.39 | −9.21 |
| tote / 3 素材 / 0.40 | 92.76 | 98.83 | −6.07 |
| shirt / 2 素材 / 0.70 | 94.73 | 92.19 | **+2.54** |

结论：模型出稿**多数时候不如**本地 best-of-N（素材多、构图密时差 9 分），但偶尔更好。
因此闸门策略是：**双跑 + 取高**，而不是一刀切切换到求解器。
