import type { CarrierFamily, MotifInstanceSpec } from "@/lib/types/placement";
import type { TechniqueCategory } from "@/lib/types";
import {
  ANCHOR_UV,
  CARRIER_FAMILY_ANCHORS,
  normalizePlacementV4,
} from "@/lib/types/placement";

/**
 * 本地版式求解器（§9 第 1 步：把"求解"从"绘制"和"模型"里独立出来）。
 *
 * 这一层只做纯计算：给定 seed / 载体族 / 素材列表，产出一组**可复现**的实例。
 * 碰撞、接缝、安全区不在这里重写一遍 —— 直接复用 normalizePlacementV4，
 * 保证"求解器的输出"和"模型/预设的输出"走同一套约束，不会出现两套判据。
 *
 * 三个使用场景：
 *  1. 模型不可用时的兜底（当前唯一接入点，见 placement-planner 的 fallbackV4）；
 *  2. 离线批量生成候选版式（候选库的前置）；
 *  3. 回归测试里当"确定性的版式发生器"用。
 *
 * 设计约束：
 *  - 同 seed 必须字节级可复现：全程只用 mulberry32，不碰 Math.random / Date。
 *  - 素材之间尽量不重复：先按 seed 洗牌取不重复，用完才回头复用并加镜像。
 *  - 尺度梯度 1 : 0.62 : 0.38（主纹 / 次纹 / 点缀），这是评审过的视觉比例。
 */

const HERO_SCALE = 0.42;
const ECHO_RATIOS = [0.62, 0.38];
const JITTER = 0.03;

export interface SolveLayoutInput {
  /** 任意可序列化的 seed；同 seed 同结果 */
  seed: string;
  family: CarrierFamily;
  techniqueId: string;
  category: TechniqueCategory;
  uvMode?: "cyl" | "planar";
  worldAspect?: number;
  breathing?: number;
  /** 可用素材（内容寻址 id） */
  assets: readonly string[];
  /** 已锁定的手动实例：参与碰撞避让，本身不被移动 */
  locked?: readonly MotifInstanceSpec[];
  /** AI 实例上限，默认 3（与 breathing 分档一致），最多 6 */
  maxInstances?: number;
}

/** FNV-1a：把 seed 字符串变成 32 位种子 */
function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** mulberry32：小而稳的确定性 PRNG */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 呼吸感决定枚数：松（大 breathing）就少而大，紧就多而小 */
function targetCount(breathing: number, cap: number): number {
  const tier = breathing >= 0.62 ? 1 : breathing >= 0.4 ? 2 : 3;
  return Math.max(1, Math.min(tier, cap));
}

/** 在族的允许锚点里等距挑 n 个，避免全挤在一侧 */
function pickAnchors(family: CarrierFamily, count: number): string[] {
  const allowed = CARRIER_FAMILY_ANCHORS[family];
  if (!allowed.length) return [];
  if (count >= allowed.length) return [...allowed];
  const picked: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const index = count === 1 ? Math.floor(allowed.length / 2) : Math.round((i * (allowed.length - 1)) / (count - 1));
    const anchor = allowed[Math.min(allowed.length - 1, Math.max(0, index))];
    if (!picked.includes(anchor)) picked.push(anchor);
  }
  // 等距取值偶尔会撞一起，用剩余锚点补齐
  for (const anchor of allowed) {
    if (picked.length >= count) break;
    if (!picked.includes(anchor)) picked.push(anchor);
  }
  return picked.slice(0, count);
}

/**
 * 求解一组版式。返回 AI 实例（手动实例不进返回值，原样由调用方保留）。
 */
export function solveLayout(input: SolveLayoutInput): MotifInstanceSpec[] {
  const assets = [...new Set(input.assets.filter(Boolean))];
  if (!assets.length) return [];

  const uvMode = input.uvMode ?? "cyl";
  const worldAspect = input.worldAspect ?? 1;
  const breathing = Math.max(0.15, Math.min(0.85, input.breathing ?? 0.55));
  const manualCount = input.locked?.length ?? 0;
  const cap = Math.max(0, Math.min(input.maxInstances ?? 3, 6, 8 - manualCount));
  if (cap === 0) return [];

  const rnd = mulberry32(hashString(input.seed));
  const count = targetCount(breathing, cap);
  const anchors = pickAnchors(input.family, count);

  // 素材洗牌：同 seed 顺序稳定；素材不够时回头复用并加镜像
  const shuffled = [...assets];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const drafts = anchors.map((anchor, index) => {
    const assetId = shuffled[index % shuffled.length];
    const [baseU, baseV] = ANCHOR_UV[anchor as keyof typeof ANCHOR_UV] ?? [0.5, 0.5];
    const scale = index === 0 ? HERO_SCALE : HERO_SCALE * (ECHO_RATIOS[index - 1] ?? 0.38);
    const rotation = index === 0 ? 0 : (index % 2 === 1 ? 1 : -1) * (12 + Math.floor(rnd() * 13));
    return {
      id: `solve-${index}-${assetId.slice(0, 4)}`,
      assetId,
      u: Math.max(0, Math.min(1, baseU + (rnd() * 2 - 1) * JITTER)),
      v: Math.max(0, Math.min(1, baseV + (rnd() * 2 - 1) * JITTER)),
      anchor,
      scale,
      rotation,
      mirror: index >= shuffled.length ? true : rnd() > 0.82,
      dyeDepth: index === 0 ? 0.95 : 0.92 - index * 0.06,
      order: index,
      origin: "ai" as const,
      recolor: false,
    };
  });

  // 交给归一化层解决碰撞/接缝/安全区，避免两套判据
  const normalized = normalizePlacementV4(
    {
      version: 4,
      mode: "composed",
      breathing,
      baseWash: { kind: "none", intensity: 0, span: 0, angle: 0 },
      accents: { kind: "none", density: 0 },
      instances: drafts,
      source: "preset",
    },
    {
      family: input.family,
      techniqueId: input.techniqueId,
      category: input.category,
      breathing,
      mode: "composed",
      uvMode,
      worldAspect,
      allowedAssetIds: assets,
      lockedInstances: input.locked,
    },
  );

  if (!normalized) return [];
  return normalized.instances
    .filter((inst) => inst.origin === "ai")
    .map((inst, index) => ({ ...inst, order: index }));
}

/** 给测试与离线批处理用：把求解结果包成 PlacementV4 */
export function solveLayoutPlacement(input: SolveLayoutInput) {
  const instances = solveLayout(input);
  if (!instances.length) return null;
  const manualCount = input.locked?.length ?? 0;
  return {
    version: 4 as const,
    mode: "composed" as const,
    breathing: Math.max(0.15, Math.min(0.85, input.breathing ?? 0.55)),
    instances: [...(input.locked ?? []), ...instances].map((inst, index) => ({ ...inst, order: index })),
    baseWash: { kind: "none" as const, intensity: 0, span: 0, angle: 0 },
    accents: { kind: "none" as const, density: 0 },
    source: manualCount > 0 ? ("mixed" as const) : ("preset" as const),
  };
}