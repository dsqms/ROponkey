/**
 * 排版构图质量评分（proxy score）。
 *
 * 为什么需要它：现在的排版质量只能靠人眼看截图判断，改一次参数就得肉眼比一遍，
 * 既不可回归也不可比较。这里把"构图好坏"拆成六个可计算的量，加权成一个 0–100 的分数，
 * 让 `npm test` 能守住它 —— 分数掉了就说明改动伤到了构图质量。
 *
 * 六个量的取向（都是 0..1 的「越好越高」，除 overlap/duplicate 是反向）：
 *
 *   coverage  画面被纹样覆盖的比例。太空显单调，太满显拥挤，取带状最优。
 *   overlap   实例之间的相互压叠程度。越低越好，同一个地方叠两枚没有意义。
 *   entropy   实例在 4×4 网格上的分布熵。衡量"是否都挤在一处"。
 *   scaleVar  尺度的变异系数。全一样大显得机械，差异过大又失衡。
 *   margin    离画布边缘的余量。贴边的纹样会被裁切。
 *   duplicate 同一素材重复出现的比例。素材只有 1 张时三格全是它，就是这里扣分。
 *
 * 这些指标是**代理指标**，不等于"好看"；它的作用是在没有人眼参与时，
 * 挡住"构图退化"这类回归，而不是给审美打分。
 */

export interface ScorableInstance {
  u: number;
  v: number;
  scale: number;
  assetId: string;
}

export interface ScoreOptions {
  /** 画布格数，默认 48×48 采样 */
  grid?: number;
  /**
   * u 是否为圆周（柱面模式）。柱面上 u=0 与 u=1 是同一条线，
   * 不存在"左右边缘裁切"，所以 margin 只看上下，否则会把绕到背后的纹样误判为贴边。
   */
  wrapU?: boolean;
  /**
   * 调用方手里有多少个不同素材。只给 1 个素材时，"重复使用"是输入决定的、
   * 不是构图缺陷，不该扣分。缺省视为充足。
   */
  assetsAvailable?: number;
}

export interface ScoreMetrics {
  coverage: number;
  overlap: number;
  entropy: number;
  scaleVar: number;
  margin: number;
  duplicate: number;
}

export interface ScoreResult {
  score: number;
  metrics: ScoreMetrics;
  penalties: string[];
}

/** 视觉足迹半径：与渲染侧 `ry = 0.5 * scale * S` 同口径（画布为 S×S 方阵） */
function footprint(scale: number): number {
  return Math.max(scale, 0.001) * 0.5;
}

/** 带状最优：落在 [lo,hi] 内给满分，往外线性衰减到 0 */
function bandGoodness(value: number, lo: number, hi: number, falloff: number): number {
  if (value >= lo && value <= hi) return 1;
  const distance = value < lo ? lo - value : value - hi;
  return Math.max(0, 1 - distance / falloff);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

const WEIGHTS: Record<keyof ScoreMetrics, number> = {
  coverage: 0.3,
  overlap: 0.25,
  entropy: 0.2,
  scaleVar: 0.1,
  margin: 0.1,
  duplicate: 0.05,
};

/**
 * 给一组实例打分。纯函数：同样的输入永远得到同样的输出，不依赖时间与随机源。
 */
export function scorePlacement(
  instances: readonly ScorableInstance[],
  options: ScoreOptions = {},
): ScoreResult {
  const penalties: string[] = [];
  const empty: ScoreResult = {
    score: 0,
    metrics: { coverage: 0, overlap: 0, entropy: 0, scaleVar: 0, margin: 0, duplicate: 0 },
    penalties: ["空构图"],
  };
  if (!instances.length) return empty;

  const grid = Math.max(8, Math.min(96, Math.floor(options.grid ?? 48)));
  const coords = instances.map((inst) => ({
    // UV → 画布：v 轴翻转，与 lib/render/placement-composer 的 uvToCanvas 一致
    x: clamp01(inst.u),
    y: 1 - clamp01(inst.v),
    r: footprint(inst.scale),
    assetId: inst.assetId,
    scale: inst.scale,
  }));

  // ---- coverage：网格采样 + 距离场 ----
  let covered = 0;
  const total = grid * grid;
  for (let gy = 0; gy < grid; gy += 1) {
    const py = (gy + 0.5) / grid;
    for (let gx = 0; gx < grid; gx += 1) {
      const px = (gx + 0.5) / grid;
      for (const c of coords) {
        const dx = px - c.x;
        const dy = py - c.y;
        if (dx * dx + dy * dy <= c.r * c.r) {
          covered += 1;
          break;
        }
      }
    }
  }
  const coverage = covered / total;

  // ---- overlap：按**排版契约**判定，而不是按"两个圆是否相交" ----
  // 排版层认定 `d ≥ 0.45×(r1+r2)` 即为不重叠（r = 0.42×scale）。
  // 早先这里用 d < r1+r2（半径取 0.5×scale），比契约严 2.6 倍，
  // 把设计允许的相邻间距全判成重叠，导致两套口径互相打脸。现已统一。
  const layoutRadius = (scale: number) => 0.42 * Math.max(scale, 0.001);
  const wrapUForOverlap = options.wrapU === true;
  let overlapSum = 0;
  let pairs = 0;
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = i + 1; j < coords.length; j += 1) {
      const a = coords[i];
      const b = coords[j];
      let du = Math.abs(a.x - b.x);
      // 平面模式下左右是两条真实边界，不能环面折叠
      if (wrapUForOverlap) du = Math.min(du, 1 - du);
      const d = Math.sqrt(du * du + (a.y - b.y) ** 2);
      const threshold = 0.45 * (layoutRadius(a.scale) + layoutRadius(b.scale));
      pairs += 1;
      if (d < threshold) overlapSum += (threshold - d) / threshold;
    }
  }
  const overlap = pairs > 0 ? clamp01(overlapSum / pairs) : 0;

  // ---- entropy：4×4 网格上的分布熵（归一化到 0..1） ----
  const bins = new Array(16).fill(0);
  for (const c of coords) {
    const bx = Math.min(3, Math.max(0, Math.floor(c.x * 4)));
    const by = Math.min(3, Math.max(0, Math.floor(c.y * 4)));
    bins[by * 4 + bx] += 1;
  }
  let entropy = 0;
  for (const count of bins) {
    if (!count) continue;
    const p = count / coords.length;
    entropy -= p * Math.log2(p);
  }
  const maxEntropy = Math.log2(Math.min(16, coords.length));
  // 只有一枚实例时不存在"分布集中"这回事（分母为 0）。早先这里直接算成 0 分，
  // 等于对"设计上就该只放一枚"的稀疏构图重罚 20 分。单枚视为不受该项约束。
  const entropyRatio =
    coords.length <= 1 || maxEntropy <= 0 ? 1 : clamp01(entropy / maxEntropy);

  // ---- scaleVar：尺度变异系数，落在 0.15–0.45 最自然 ----
  const meanScale = coords.reduce((sum, c) => sum + c.scale, 0) / coords.length;
  const variance =
    coords.reduce((sum, c) => sum + (c.scale - meanScale) ** 2, 0) / coords.length;
  const scaleVar = meanScale > 0 ? Math.sqrt(variance) / meanScale : 0;

  // ---- margin：只惩罚"真的会裁切"，贴边本身是合法的构图手法 ----
  // 余量 ≥0 表示不裁切（下摆纹样贴边是有意为之），负值才是溢出。
  // 0 余量给 0.5 分，0.08 以上满分，-0.08 以下 0 分，中间线性。
  const wrapU = options.wrapU === true;
  let minMargin = 1;
  for (const c of coords) {
    const vertical = Math.min(c.y, 1 - c.y);
    const clearance = wrapU ? vertical - c.r : Math.min(c.x, 1 - c.x, vertical) - c.r;
    minMargin = Math.min(minMargin, clearance);
  }
  const marginRatio = clamp01(0.5 + minMargin / 0.16);
  if (minMargin < 0) {
    penalties.push("有实例超出画布边界（会被裁切）");
  } else if (minMargin < 0.02) {
    penalties.push("有实例紧贴边界");
  }

  // ---- duplicate：同素材重复使用的比例 ----
  const counts = new Map<string, number>();
  for (const c of coords) counts.set(c.assetId, (counts.get(c.assetId) ?? 0) + 1);
  const duplicated = [...counts.values()].reduce((sum, n) => sum + Math.max(0, n - 1), 0);
  const duplicate = coords.length > 1 ? duplicated / (coords.length - 1) : 0;
  // 素材池只有 1 个时，重复是输入决定的（模型/用户只挑了一张），不是构图缺陷。
  // 同"单枚实例不该被判分布集中"是一类问题：不能因为输入不可能，就给构图扣分。
  const assetsAvailable = options.assetsAvailable ?? Math.max(counts.size, 2);
  const duplicatePenalty = assetsAvailable <= 1 ? 0 : duplicate;

  // ---- 组合 ----
  const coverageGood = bandGoodness(coverage, 0.18, 0.55, 0.35);
  const overlapGood = 1 - overlap;
  const scaleGood = bandGoodness(scaleVar, 0.15, 0.45, 0.35);
  if (coverage > 0.75) penalties.push("覆盖过满");
  if (overlap > 0.15) penalties.push("实例互相压叠");
  if (entropyRatio < 0.5 && coords.length > 2) penalties.push("分布过于集中");
  if (duplicatePenalty > 0.5) penalties.push("素材重复过多");

  const metrics: ScoreMetrics = {
    coverage: Number(coverage.toFixed(4)),
    overlap: Number(overlap.toFixed(4)),
    entropy: Number(entropyRatio.toFixed(4)),
    scaleVar: Number(scaleVar.toFixed(4)),
    margin: Number(marginRatio.toFixed(4)),
    duplicate: Number(duplicate.toFixed(4)),
  };

  const score =
    100 *
    (WEIGHTS.coverage * coverageGood +
      WEIGHTS.overlap * overlapGood +
      WEIGHTS.entropy * entropyRatio +
      WEIGHTS.scaleVar * scaleGood +
      WEIGHTS.margin * marginRatio +
      WEIGHTS.duplicate * (1 - duplicatePenalty));

  return { score: Number(score.toFixed(2)), metrics, penalties };
}

/** 给测试与报表用的可读摘要 */
export function describeScore(result: ScoreResult): string {
  const { metrics } = result;
  return (
    `score=${result.score} ` +
    `coverage=${metrics.coverage} overlap=${metrics.overlap} entropy=${metrics.entropy} ` +
    `scaleVar=${metrics.scaleVar} margin=${metrics.margin} duplicate=${metrics.duplicate}`
  );
}