/**
 * 版式及格线闸门。
 *
 * 背景：链路是「模型出稿 → 模板对齐」，中间没有打分。实测（2026-12-03，4 组同输入）：
 *
 *   用例                      LLM 分   best-of-8   差
 *   dress / 3素材 / 0.55      96.25     97.43    -1.18
 *   dress / 6素材 / 0.30      88.18     97.39    -9.21
 *   tote  / 3素材 / 0.40      92.76     98.83    -6.07
 *   shirt / 2素材 / 0.70      94.73     92.19    +2.54
 *
 * 也就是说模型出稿**大多数时候不如本地 best-of-N**，素材多、构图密时差距最大（-9 分）。
 * 但它偶尔更好（第 4 组 +2.5），所以不能一刀切换成求解器 ——
 * 正确做法是：给模型稿设一条**及格线**，过了就保留它的意图，没过就换成最优本地版式。
 *
 * 阈值取 90：从上面 4 组看，只会替换掉 88.18 那一组，不会把 92/94/96 的稿子误伤。
 */

import type { MotifInstanceSpec } from "@/lib/types/placement";
import { scorePlacement } from "./score";

export interface GateOptions {
  /** 及格线，默认 90 */
  minScore?: number;
  /** 柱面模式（u 是圆周） */
  wrapU?: boolean;
  /** 调用方手里有几个素材（只给 1 个时重复不扣分） */
  assetsAvailable?: number;
}

export interface GateVerdict {
  score: number;
  passes: boolean;
  /** 便于日志与复盘：各项指标 */
  metrics: ReturnType<typeof scorePlacement>["metrics"];
  penalties: string[];
}

/**
 * 这一档要不要过闸门。
 *
 * 18 组实测（breathing 0.75 共 6 组）显示：稀疏构图里**模型全部获胜**
 * （Δ = −6.75 / −2.58 / −0.37 / −6.78 / −2.54 / −1.98），
 * 密集构图才是本地赢。所以 0.62 以上直接跳过闸门 ——
 * 既省一次 best-of-N，也避免把模型更好的稿子误换掉。
 *
 * 0.62 这个分界与 V3 契约里"breathing ≥ 0.62 → 1 枚"的档位一致。
 * force = true 时仍然过闸门（留一个强制开关便于复测）。
 */
export function shouldGate(breathing: number, force = false): boolean {
  if (force) return true;
  return !(breathing >= 0.62);
}

/** 只评估 AI 实例（手动实例是用户摆的，不该被评分左右） */
export function evaluateLayoutInstances(
  instances: readonly MotifInstanceSpec[],
  options: GateOptions = {},
): GateVerdict {
  const ai = instances.filter((inst) => inst.origin !== "manual");
  const minScore = options.minScore ?? 90;
  if (!ai.length) {
    return {
      score: 0,
      passes: false,
      metrics: { coverage: 0, overlap: 0, entropy: 0, scaleVar: 0, margin: 0, duplicate: 0 },
      penalties: ["空构图"],
    };
  }
  const result = scorePlacement(ai, {
    wrapU: options.wrapU,
    assetsAvailable: options.assetsAvailable,
  });
  return {
    score: result.score,
    passes: result.score >= minScore,
    metrics: result.metrics,
    penalties: result.penalties,
  };
}