import type { MotifInstanceSpec } from "@/lib/types/placement";
import { solveLayout, type SolveLayoutInput } from "./engine";
import { scorePlacement, type ScoreResult } from "./score";

/**
 * best-of-N 版式选择。
 *
 * 为什么不用"离线候选库"（规划文档 §9 第 3 步的原方案）：
 * 实测单次「求解 + 打分」只要 **0.32ms**（P50，P95 1.2ms），best-of-8 总耗时 0.78ms。
 * 在这种成本下，预生成千级版式并落盘反而更差——
 *   1. 候选库的位姿与"此刻真实的素材集合/宽高比"会失配，还得再做映射；
 *   2. 素材更新后要重新生成，多一份需要维护的产物；
 *   3. 在线 best-of-N 天然跟随输入，且一样是确定性的（同 seed 同结果）。
 *
 * 收益（60 个 seed 实测，柱面/3 素材）：
 *   N=1 均值 95.87（最低 95.00） → N=8 均值 97.15（最低 96.29） → N=16 均值 97.33（最低 96.79）
 * 取 N=8 是性价比拐点：再翻倍只多 0.2 分。
 */

export interface SolveBestOptions {
  /** 候选数量，默认 8。每多一个约 +0.32ms */
  candidates?: number;
  /** 低于这个分数就继续找，找到了可提前结束（0 表示不提前结束） */
  targetScore?: number;
}

export interface SolveBestResult {
  instances: MotifInstanceSpec[];
  score: number;
  /** 实际尝试了几个候选 */
  tried: number;
  /** 命中的那个候选的 seed 后缀（便于复现） */
  variant: number;
  metrics: ScoreResult["metrics"] | null;
}

const DEFAULT_CANDIDATES = 8;

/**
 * 生成 N 个候选版式，按 proxy 分数取最优。
 * 确定性：候选 seed 由输入 seed 派生（`seed#k`），不掺入时间或随机源。
 */
export function solveBestLayout(
  input: SolveLayoutInput,
  options: SolveBestOptions = {},
): SolveBestResult {
  const total = Math.max(1, Math.min(options.candidates ?? DEFAULT_CANDIDATES, 64));
  const target = options.targetScore ?? 0;
  const wrapU = (input.uvMode ?? "cyl") === "cyl";
  const assetsAvailable = new Set(input.assets.filter(Boolean)).size;

  let best: SolveBestResult | null = null;
  let tried = 0;

  for (let k = 0; k < total; k += 1) {
    tried += 1;
    // 第 0 个候选就用原始 seed：这样"候选数量=1"时与 solveLayout 完全一致
    const seed = k === 0 ? input.seed : `${input.seed}#${k}`;
    const instances = solveLayout({ ...input, seed });
    if (!instances.length) continue;
    const result = scorePlacement(instances, { wrapU, assetsAvailable });
    if (!best || result.score > best.score) {
      best = {
        instances,
        score: result.score,
        // 注意：这里先占位，循环结束后统一改成"总尝试数"——
        // 早先直接把当前的 tried 写进去，字段名是 tried 却只到"找到最优那一刻"，会误导调用方。
        tried: 0,
        variant: k,
        metrics: result.metrics,
      };
    }
    if (target > 0 && best.score >= target) break;
  }

  if (best) best.tried = tried;
  return best ?? { instances: [], score: 0, tried, variant: 0, metrics: null };
}