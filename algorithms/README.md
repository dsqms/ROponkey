# 算法源码

| 文件 | 作用 |
|---|---|
| `render/uv-reproject.ts` | 扫描件 UV 重投影（图集 UV → 连续柱面展开，含条带检测与 LRU 缓存） |
| `render/placement-composer.ts` | 三层构图合成：baseWash / motif / accent，明度键控 + 双色重映射 |
| `render/pattern-canvas.ts` | 程序化扎染纹样（Canvas 2D），三处复用保证视觉一致 |
| `render/crackle.ts` | 冰裂纹（夹缬）笔画 |
| `render/embroidery.ts` | 刺绣针脚 |
| `render/cloth-paint.ts` | 布料涂鸦拾取与笔刷 |
| `render/albedo.ts` | 布料反照率 |
| `render/garment-shot.ts` | 成品卡片截图 |
| `render/motif-drag.ts` / `motif-preview.ts` | 纹样拖放与预览 |
| `render/use-composed-canvas.ts` | React hook 封装 |
| `placement/engine.ts` | 本地版式求解器（可复现） |
| `placement/score.ts` | 构图质量评分（六指标 → 0–100） |
| `placement/best.ts` | 在线 best-of-N（求解+打分 0.32ms） |
| `placement/gate.ts` | 版式及格线闸门（双跑取高） |

## 依赖

- `three`：仅 `uv-reproject.ts` 使用
- 宿主项目类型（`@/lib/types/...`）：这些文件来自完整工程，单独使用时需补齐类型定义或改为内联类型

## 文档

原理、公式与实测数据见 [`../docs/algorithms.md`](../docs/algorithms.md)。
