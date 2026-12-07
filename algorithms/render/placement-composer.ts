/**
 * 三层构图合成引擎（B3）
 * 
 * 职责：
 * 1. 计算 21 锚点 UV → canvas 坐标（worldAspect 影响椭圆长短轴）；
 * 2. 三层算法：baseWash（4 种）、motif（hero+echo，跨缝副本）、accent（shibori/crackle/none）；
 * 3. 明度键控 + 双色重映射；
 * 4. 渲染到浏览器 Canvas 或录制桩。
 */

import type { CanvasLike, CanvasGradientLike } from "./canvas-like";
import type { CarrierId } from "../data/carriers";
import type { DyePalette } from "../data/palettes";
import type {
  PlacementV3,
  PlacementV4,
  PlacementSpec,
  BaseWashKind,
  AccentKind,
  AccentSpec,
  MotifRole,
  SemanticAnchor,
  SEMANTIC_ANCHORS,
} from "../types/placement";
import { isPlacementV4 } from "../types/placement";
import { CARRIER_WORLD_ASPECT } from "./uv-window";
import { hashString, seededRandom } from "../utils";

export const SPRITE_SIZE = 384;

/** v4 多素材实例精灵的最长边上限（等比缩放，保留真实宽高） */
export const INSTANCE_SPRITE_MAX_SIZE = 512;

/** 21 个语义锚点的 UV 坐标（键集合必须精确等于 SEMANTIC_ANCHORS） */
export const ANCHOR_UV: Readonly<Record<SemanticAnchor, readonly [number, number]>> = {
  "front-left-shoulder": [0.32, 0.78],
  "front-right-shoulder": [0.18, 0.78],
  "front-left-chest": [0.31, 0.64],
  "front-right-chest": [0.19, 0.64],
  "front-waist-left": [0.33, 0.46],
  "front-waist-right": [0.17, 0.46],
  "hem-front-left": [0.34, 0.20],
  "hem-front-center": [0.25, 0.18],
  "hem-front-right": [0.16, 0.20],
  "back-upper-center": [0.75, 0.72],
  "back-hem-offcenter": [0.81, 0.22],
  "bag-front-center": [0.25, 0.50],
  "bag-lower-right": [0.17, 0.28],
  "bag-upper-left": [0.33, 0.70],
  "flat-center": [0.50, 0.50],
  "flat-corner-tl": [0.30, 0.70],
  "flat-corner-br": [0.70, 0.30],
  "flat-corner-tr": [0.70, 0.70],
  "flat-corner-bl": [0.30, 0.30],
  "hat-crown-front": [0.25, 0.66],
  "hat-brim-side": [0.08, 0.24],
};

export interface CompositionBoundsLike {
  worldAspect?: number;
  uSpan?: number;
  vSpan?: number;
  uvMode?: "cyl" | "planar";
}

export interface CompositionContext {
  carrierId: CarrierId;
  size?: number;
  seed?: string;
  palette: Pick<DyePalette, "clothTint" | "colors">;
  bounds?: CompositionBoundsLike | null;
  /** 素材宽高比（键为 assetId），供跨缝规划与渲染预知真实宽高 */
  assetAspectRatios?: Readonly<Record<string, number>>;
}

export interface DensityMask {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface RawRgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** v4 多素材实例精灵：保留真实宽高（勿强压正方形） */
export interface InstanceSprite<TImage = unknown> {
  image: TImage;
  width: number;
  height: number;
}

/** v4 实例精灵取图器：按实例取已解码/已重染的精灵 */
export type InstanceSpriteGetter<TImage = unknown> = (req: {
  instanceId: string;
  assetId: string;
  recolor: boolean;
  dyeDepth: number;
}) => InstanceSprite<TImage> | null;

export type CompositionLayer = "base" | "motif" | "accent";

export interface GradientStop {
  offset: number;
  color: string;
}

export type PaintFillSpec =
  | { kind: "solid"; color: string }
  | { kind: "linear"; x0: number; y0: number; x1: number; y1: number; stops: readonly GradientStop[] }
  | { kind: "radial"; x0: number; y0: number; r0: number; x1: number; y1: number; r1: number; stops: readonly GradientStop[] };

export type DrawOp =
  | { kind: "fill-rect"; layer: CompositionLayer; x: number; y: number; w: number; h: number; fill: PaintFillSpec; alpha?: number }
  | { kind: "fill-polygon"; layer: CompositionLayer; points: readonly (readonly [number, number])[]; fill: PaintFillSpec; alpha?: number }
  | { kind: "radial-disc"; layer: CompositionLayer; cx: number; cy: number; rx: number; ry: number; stops: readonly GradientStop[]; alpha?: number }
  | { kind: "motif-sprite"; layer: "motif"; motifIndex: number; role: MotifRole; anchor: SemanticAnchor; cx: number; cy: number; rx: number; ry: number; rotationRad: number; mirror: boolean; dyeDepth: number; isSeamWrap: boolean; fallbackPrimary: string; fallbackAccent: string }
  | { kind: "motif-instance"; layer: "motif"; instanceId: string; assetId: string; order: number; cx: number; cy: number; ry: number; worldAspect: number; aspectRatio: number; rotationRad: number; mirror: boolean; dyeDepth: number; recolor: boolean; isSeamWrap: boolean; fallbackPrimary: string; fallbackAccent: string }
  | { kind: "shibori-dot"; layer: "accent"; cx: number; cy: number; rx: number; ry: number; ringColor: string; haloColor: string; lineWidth: number; alpha: number; isSeamWrap: boolean }
  | { kind: "stroke-polyline"; layer: CompositionLayer; points: readonly (readonly [number, number])[]; closed: boolean; strokeColor: string; lineWidth: number; lineCap?: CanvasLineCap; lineJoin?: CanvasLineJoin; alpha?: number };

/** UV → Canvas 坐标 */
export function uvToCanvas(u: number, v: number, S = 1024): readonly [number, number] {
  return [u * S, (1 - v) * S];
}

/** 解析 worldAspect（带 NaN 兜底） */
export function resolveCompositionAspect(ctx: CompositionContext): number {
  const raw = ctx.bounds?.worldAspect;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return CARRIER_WORLD_ASPECT[ctx.carrierId];
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace("#", "");
  return [
    Number.parseInt(c.slice(0, 2), 16),
    Number.parseInt(c.slice(2, 4), 16),
    Number.parseInt(c.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const rr = Math.round(clamp(r, 0, 255));
  const gg = Math.round(clamp(g, 0, 255));
  const bb = Math.round(clamp(b, 0, 255));
  return `#${rr.toString(16).padStart(2, "0")}${gg.toString(16).padStart(2, "0")}${bb.toString(16).padStart(2, "0")}`;
}

function rgbToLuminance(r: number, g: number, b: number): number {
  const sR = r / 255;
  const sG = g / 255;
  const sB = b / 255;
  const rLin = sR <= 0.04045 ? sR / 12.92 : Math.pow((sR + 0.055) / 1.055, 2.4);
  const gLin = sG <= 0.04045 ? sG / 12.92 : Math.pow((sG + 0.055) / 1.055, 2.4);
  const bLin = sB <= 0.04045 ? sB / 12.92 : Math.pow((sB + 0.055) / 1.055, 2.4);
  return 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
}

/** 明度键控：提取密度掩码（带外圈衰减） */
export function extractMotifDensityMask(img: RawRgbaImage): DensityMask {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);
  
  const cx = width / 2;
  const cy = height / 2;
  const Rs = Math.min(cx, cy);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];

      const aFrac = a / 255;
      const Lrgb = rgbToLuminance(r, g, b);
      const L = 1 - (1 - Lrgb) * aFrac;

      let d = 0;
      if (L < 0.94) {
        d = clamp((0.94 - L) / 0.80, 0, 1);
        d = Math.pow(d, 0.92);
      }

      // 外圈衰减
      const dx = x - cx;
      const dy = y - cy;
      const r_norm = Math.hypot(dx, dy) / Rs;
      let w_edge = 1;
      if (r_norm > 0.78) {
        if (r_norm >= 1) {
          w_edge = 0;
        } else {
          const t = (r_norm - 0.78) / (1 - 0.78);
          w_edge = 1 - smoothstep(t);
        }
      }

      mask[y * width + x] = Math.round(d * w_edge * 255);
    }
  }

  return { width, height, data: mask };
}

/**
 * 实例重染密度掩码：与 extractMotifDensityMask 同源的明度键控，
 * 但**不做** 0.78 圆角暗角衰减——保留矩形四角，防裁切长条素材被压成椭圆。
 */
export function extractInstanceRecolorMask(img: RawRgbaImage): DensityMask {
  const { width, height, data } = img;
  const mask = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];

      const aFrac = a / 255;
      const Lrgb = rgbToLuminance(r, g, b);
      const L = 1 - (1 - Lrgb) * aFrac;

      let d = 0;
      if (L < 0.94) {
        d = clamp((0.94 - L) / 0.80, 0, 1);
        d = Math.pow(d, 0.92);
      }

      mask[y * width + x] = Math.round(d * 255);
    }
  }

  return { width, height, data: mask };
}

/** 双色重映射：256 项 LUT */
export function tintDensityMask(
  mask: DensityMask,
  primaryDye: string,
  accentDye: string,
  dyeDepth: number
): RawRgbaImage {
  const { width, height, data: maskData } = mask;
  const rgba = new Uint8ClampedArray(width * height * 4);

  const [pr, pg, pb] = hexToRgb(primaryDye);
  const [ar, ag, ab] = hexToRgb(accentDye);

  // 构建 LUT
  const lut: Array<{ r: number; g: number; b: number; a: number }> = [];
  for (let q = 0; q <= 255; q++) {
    if (q === 0) {
      lut.push({ r: 0, g: 0, b: 0, a: 0 });
      continue;
    }
    const d = (q / 255) * dyeDepth;
    if (d <= 0.45) {
      const alpha = Math.max(1, Math.round((d / 0.45) * 216));
      lut.push({ r: ar, g: ag, b: ab, a: alpha });
    } else {
      const t = (d - 0.45) / 0.55;
      const s = smoothstep(t);
      const rr = Math.round(lerp(ar, pr, s));
      const gg = Math.round(lerp(ag, pg, s));
      const bb = Math.round(lerp(ab, pb, s));
      const alpha = Math.round(216 + s * 39);
      lut.push({ r: rr, g: gg, b: bb, a: alpha });
    }
  }

  for (let i = 0; i < width * height; i++) {
    const q = maskData[i];
    const c = lut[q];
    rgba[i * 4] = c.r;
    rgba[i * 4 + 1] = c.g;
    rgba[i * 4 + 2] = c.b;
    rgba[i * 4 + 3] = c.a;
  }

  return { width, height, data: rgba };
}

/** 生成构图指令（v3 单主纹 / v4 多素材实例分派） */
export function planComposition(placement: PlacementSpec, ctx: CompositionContext): DrawOp[] {
  if (isPlacementV4(placement)) {
    return planCompositionV4(placement, ctx);
  }
  return planCompositionV3(placement, ctx);
}

/** v3 单主纹构图（B3 逻辑一字不改） */
function planCompositionV3(placement: PlacementV3, ctx: CompositionContext): DrawOp[] {
  const S = ctx.size ?? 1024;
  const seed = ctx.seed ?? ctx.carrierId;
  const worldAspect = resolveCompositionAspect(ctx);
  const uvMode = ctx.bounds?.uvMode ?? "cyl";
  const isPlanar = uvMode === "planar";

  const ops: DrawOp[] = [];
  const { baseWash, motifs, accents, breathing } = placement;
  const { clothTint, colors } = ctx.palette;
  const [_blank, primaryDye, accentDye] = colors;

  // 底韵第一条：满幅 clothTint
  ops.push({
    kind: "fill-rect",
    layer: "base",
    x: 0,
    y: 0,
    w: S,
    h: S,
    fill: { kind: "solid", color: clothTint },
  });

  // 底韵具体算法
  if (baseWash.kind === "hem-ombre") {
    const { intensity, span } = baseWash;
    const rand1 = seededRandom(hashString(seed + "hem-phi1"));
    const rand2 = seededRandom(hashString(seed + "hem-phi2"));
    const phi1 = rand1() * Math.PI * 2;
    const phi2 = rand2() * Math.PI * 2;

    // 96 段折线
    const points: [number, number][] = [];
    for (let i = 0; i <= 96; i++) {
      const u = i / 96;
      const delta = 0.025 * Math.sin(2 * Math.PI * 3 * u + phi1) + 0.012 * Math.sin(2 * Math.PI * 7 * u + phi2);
      const vc = span + delta;
      const [x, y] = uvToCanvas(u, vc, S);
      points.push([x, y]);
    }

    // 外晕
    const outerV = span * 1.18;
    const outerPoints: [number, number][] = [[0, S], ...points, [S, S]];
    ops.push({
      kind: "fill-polygon",
      layer: "base",
      points: outerPoints,
      fill: {
        kind: "linear",
        x0: 0,
        y0: uvToCanvas(0, outerV, S)[1],
        x1: 0,
        y1: S,
        stops: [
          { offset: 0, color: hexWithAlpha(primaryDye, intensity) },
          { offset: 0.5, color: hexWithAlpha(accentDye, 0.48 * intensity) },
          { offset: 1, color: hexWithAlpha(accentDye, 0) },
        ],
      },
    });

    // 主染带
    const innerV = span * 0.82;
    const innerPoints: [number, number][] = [];
    for (let i = 0; i <= 96; i++) {
      const u = i / 96;
      const delta = 0.025 * Math.sin(2 * Math.PI * 3 * u + phi1) + 0.012 * Math.sin(2 * Math.PI * 7 * u + phi2);
      const vc = innerV + delta * (innerV / span);
      const [x, y] = uvToCanvas(u, vc, S);
      innerPoints.push([x, y]);
    }
    const mainPoints: [number, number][] = [[0, S], ...innerPoints.reverse(), ...points, [S, S]];
    ops.push({
      kind: "fill-polygon",
      layer: "base",
      points: mainPoints,
      fill: {
        kind: "linear",
        x0: 0,
        y0: uvToCanvas(0, innerV, S)[1],
        x1: 0,
        y1: uvToCanvas(0, outerV, S)[1],
        stops: [
          { offset: 0, color: hexWithAlpha(primaryDye, intensity) },
          { offset: 1, color: hexWithAlpha(primaryDye, 0) },
        ],
      },
    });
  } else if (baseWash.kind === "diagonal-mist") {
    const { intensity, span, angle } = baseWash;
    const tilt = (0.24 * Math.tan((angle * Math.PI) / 180)) / Math.tan((35 * Math.PI) / 180);
    const u0 = isPlanar ? 0.5 : 0.25;
    const dir = angle >= 0 ? 1 : -1;
    const rand1 = seededRandom(hashString(seed + "diag-phi1"));
    const phi1 = rand1() * Math.PI * 2;

    const puffRand = seededRandom(hashString(seed + "diag-puff"));
    for (let i = 0; i < 32; i++) {
      const u = puffRand();
      const vc = 0.52 + dir * tilt * Math.sin(2 * Math.PI * (u - u0)) + 0.015 * Math.sin(2 * Math.PI * 2 * u + phi1);
      const vcClamped = clamp(vc, 0.05, 0.95);
      const [cx, cy] = uvToCanvas(u, vcClamped, S);
      const ryPuff = span * 0.5 * S;
      const rx = clamp(ryPuff / worldAspect, 0.08 * S, 0.45 * S);
      ops.push({
        kind: "radial-disc",
        layer: "base",
        cx,
        cy,
        rx,
        ry: ryPuff,
        stops: [
          { offset: 0, color: hexWithAlpha(primaryDye, intensity * 0.6) },
          { offset: 0.5, color: hexWithAlpha(accentDye, intensity * 0.3) },
          { offset: 1, color: hexWithAlpha(accentDye, 0) },
        ],
        alpha: 0.7,
      });

      // 跨缝补绘
      if (!isPlanar) {
        if (cx - rx < 0) {
          ops.push({
            kind: "radial-disc",
            layer: "base",
            cx: cx + S,
            cy,
            rx,
            ry: ryPuff,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, intensity * 0.6) },
              { offset: 0.5, color: hexWithAlpha(accentDye, intensity * 0.3) },
              { offset: 1, color: hexWithAlpha(accentDye, 0) },
            ],
            alpha: 0.7,
          });
        }
        if (cx + rx > S) {
          ops.push({
            kind: "radial-disc",
            layer: "base",
            cx: cx - S,
            cy,
            rx,
            ry: ryPuff,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, intensity * 0.6) },
              { offset: 0.5, color: hexWithAlpha(accentDye, intensity * 0.3) },
              { offset: 1, color: hexWithAlpha(accentDye, 0) },
            ],
            alpha: 0.7,
          });
        }
      }
    }
  } else if (baseWash.kind === "framed-border") {
    const { intensity, span } = baseWash;
    const b = span * 0.35 * S;
    const fade = 1.45 * b;

    // 四边框带
    for (const edge of ["top", "bottom", "left", "right"] as const) {
      if (edge === "top") {
        ops.push({
          kind: "fill-rect",
          layer: "base",
          x: 0,
          y: 0,
          w: S,
          h: fade,
          fill: {
            kind: "linear",
            x0: 0,
            y0: 0,
            x1: 0,
            y1: fade,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, intensity) },
              { offset: b / fade, color: hexWithAlpha(primaryDye, intensity) },
              { offset: 1, color: hexWithAlpha(primaryDye, 0) },
            ],
          },
        });
      } else if (edge === "bottom") {
        ops.push({
          kind: "fill-rect",
          layer: "base",
          x: 0,
          y: S - fade,
          w: S,
          h: fade,
          fill: {
            kind: "linear",
            x0: 0,
            y0: S - fade,
            x1: 0,
            y1: S,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, 0) },
              { offset: 1 - b / fade, color: hexWithAlpha(primaryDye, intensity) },
              { offset: 1, color: hexWithAlpha(primaryDye, intensity) },
            ],
          },
        });
      } else if (edge === "left") {
        ops.push({
          kind: "fill-rect",
          layer: "base",
          x: 0,
          y: 0,
          w: fade,
          h: S,
          fill: {
            kind: "linear",
            x0: 0,
            y0: 0,
            x1: fade,
            y1: 0,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, intensity) },
              { offset: b / fade, color: hexWithAlpha(primaryDye, intensity) },
              { offset: 1, color: hexWithAlpha(primaryDye, 0) },
            ],
          },
        });
      } else {
        ops.push({
          kind: "fill-rect",
          layer: "base",
          x: S - fade,
          y: 0,
          w: fade,
          h: S,
          fill: {
            kind: "linear",
            x0: S - fade,
            y0: 0,
            x1: S,
            y1: 0,
            stops: [
              { offset: 0, color: hexWithAlpha(primaryDye, 0) },
              { offset: 1 - b / fade, color: hexWithAlpha(primaryDye, intensity) },
              { offset: 1, color: hexWithAlpha(primaryDye, intensity) },
            ],
          },
        });
      }
    }

    // 两条闭合描边
    ops.push({
      kind: "stroke-polyline",
      layer: "base",
      points: [
        [b, b],
        [S - b, b],
        [S - b, S - b],
        [b, S - b],
      ],
      closed: true,
      strokeColor: hexWithAlpha(primaryDye, intensity * 0.8),
      lineWidth: 1.5,
    });
    ops.push({
      kind: "stroke-polyline",
      layer: "base",
      points: [
        [b * 0.5, b * 0.5],
        [S - b * 0.5, b * 0.5],
        [S - b * 0.5, S - b * 0.5],
        [b * 0.5, S - b * 0.5],
      ],
      closed: true,
      strokeColor: hexWithAlpha(accentDye, intensity * 0.5),
      lineWidth: 1,
    });
  } else if (baseWash.kind === "warm-cloth") {
    // 极弱暗角
    const vignR = S * 0.7;
    ops.push({
      kind: "radial-disc",
      layer: "base",
      cx: S / 2,
      cy: S / 2,
      rx: vignR,
      ry: vignR,
      stops: [
        { offset: 0, color: hexWithAlpha(primaryDye, 0) },
        { offset: 0.8, color: hexWithAlpha(primaryDye, 0) },
        { offset: 1, color: hexWithAlpha(primaryDye, 0.08) },
      ],
      alpha: 0.6,
    });
  }

  // 折枝
  for (let idx = 0; idx < motifs.length; idx++) {
    const m = motifs[idx];
    const [u, v] = ANCHOR_UV[m.anchor];
    const scale = clamp(m.scale, 0.16, 0.56);
    const ry = 0.5 * scale * S;
    const rx = ry / clamp(worldAspect, 0.6, 4.0);
    const rotationRad = clamp(m.rotation, -28, 28) * (Math.PI / 180);
    const dyeDepth = clamp(m.dyeDepth, 0.5, 1.0);

    let cx = u * S;
    const cy_raw = (1 - v) * S;
    const cy = clamp(cy_raw, ry + 0.01 * S, S - ry - 0.01 * S);

    if (isPlanar) {
      const rxLimit = 0.5 * S;
      const rxClamped = rx >= rxLimit + 0.01 * S ? rxLimit : rx;
      cx = clamp(cx, rxClamped + 0.01 * S, S - rxClamped - 0.01 * S);
      ops.push({
        kind: "motif-sprite",
        layer: "motif",
        motifIndex: idx,
        role: m.role,
        anchor: m.anchor,
        cx,
        cy,
        rx: rxClamped,
        ry,
        rotationRad,
        mirror: m.mirror,
        dyeDepth,
        isSeamWrap: false,
        fallbackPrimary: primaryDye,
        fallbackAccent: accentDye,
      });
    } else {
      // cyl
      ops.push({
        kind: "motif-sprite",
        layer: "motif",
        motifIndex: idx,
        role: m.role,
        anchor: m.anchor,
        cx,
        cy,
        rx,
        ry,
        rotationRad,
        mirror: m.mirror,
        dyeDepth,
        isSeamWrap: false,
        fallbackPrimary: primaryDye,
        fallbackAccent: accentDye,
      });

      // 跨缝副本
      if (cx - rx < 0) {
        ops.push({
          kind: "motif-sprite",
          layer: "motif",
          motifIndex: idx,
          role: m.role,
          anchor: m.anchor,
          cx: cx + S,
          cy,
          rx,
          ry,
          rotationRad,
          mirror: m.mirror,
          dyeDepth,
          isSeamWrap: true,
          fallbackPrimary: primaryDye,
          fallbackAccent: accentDye,
        });
      }
      if (cx + rx > S) {
        ops.push({
          kind: "motif-sprite",
          layer: "motif",
          motifIndex: idx,
          role: m.role,
          anchor: m.anchor,
          cx: cx - S,
          cy,
          rx,
          ry,
          rotationRad,
          mirror: m.mirror,
          dyeDepth,
          isSeamWrap: true,
          fallbackPrimary: primaryDye,
          fallbackAccent: accentDye,
        });
      }
    }
  }

  // 点缀（v3/v4 共用，B3 逻辑一字不改）
  ops.push(...planAccents(accents, seed, worldAspect, isPlanar, S, primaryDye, accentDye));

  return ops;
}

/**
 * v4 多素材实例构图。
 *
 * ① 首指令满幅 clothTint；baseWash "none" 不追加任何条纹/框线/水线，"warm-cloth" 绘极弱暗角；
 * ② 实例按 order 升序，产生真实前后遮挡；cyl 下按旋转后 X 轴投影半宽补跨缝副本；
 * ③ 点缀复用原 accents。
 */
function planCompositionV4(placement: PlacementV4, ctx: CompositionContext): DrawOp[] {
  const S = ctx.size ?? 1024;
  const seed = ctx.seed ?? ctx.carrierId;
  const worldAspectRaw = resolveCompositionAspect(ctx);
  const worldAspect = clamp(worldAspectRaw, 0.6, 4.0);
  const uvMode = ctx.bounds?.uvMode ?? "cyl";
  const isPlanar = uvMode === "planar";

  const ops: DrawOp[] = [];
  const { baseWash, instances, accents } = placement;
  const { clothTint, colors } = ctx.palette;
  const [_blank, primaryDye, accentDye] = colors;

  // 首指令：满幅 clothTint
  ops.push({
    kind: "fill-rect",
    layer: "base",
    x: 0,
    y: 0,
    w: S,
    h: S,
    fill: { kind: "solid", color: clothTint },
  });

  // 底韵：none 不追加；warm-cloth 极弱暗角
  if (baseWash.kind === "warm-cloth") {
    const vignR = S * 0.7;
    ops.push({
      kind: "radial-disc",
      layer: "base",
      cx: S / 2,
      cy: S / 2,
      rx: vignR,
      ry: vignR,
      stops: [
        { offset: 0, color: hexWithAlpha(primaryDye, 0) },
        { offset: 0.8, color: hexWithAlpha(primaryDye, 0) },
        { offset: 1, color: hexWithAlpha(primaryDye, 0.08) },
      ],
      alpha: 0.6,
    });
  }

  // 实例：order 升序 → 遮挡顺序；跨缝副本紧随主指令
  const sorted = [...instances].sort((a, b) => a.order - b.order);
  for (const inst of sorted) {
    const scale = clamp(inst.scale, 0.10, 0.75);
    const ry = 0.5 * scale * S;
    const aspectRatio = clamp(ctx.assetAspectRatios?.[inst.assetId] ?? 1, 0.1, 10);
    const rotationRad = inst.rotation * (Math.PI / 180);
    const dyeDepth = clamp(inst.dyeDepth, 0.25, 1);
    const recolor = Boolean(inst.recolor);
    const [cx, cy] = uvToCanvas(inst.u, inst.v, S);

    const base: DrawOp = {
      kind: "motif-instance",
      layer: "motif",
      instanceId: inst.id,
      assetId: inst.assetId,
      order: inst.order,
      cx,
      cy,
      ry,
      worldAspect,
      aspectRatio,
      rotationRad,
      mirror: inst.mirror,
      dyeDepth,
      recolor,
      isSeamWrap: false,
      fallbackPrimary: primaryDye,
      fallbackAccent: accentDye,
    };
    ops.push(base);

    if (!isPlanar) {
      const boundHalfX =
        (Math.abs(ry * aspectRatio * Math.cos(rotationRad)) + Math.abs(ry * Math.sin(rotationRad))) /
        worldAspect;
      if (cx - boundHalfX < 0) {
        ops.push({ ...base, cx: cx + S, isSeamWrap: true });
      }
      if (cx + boundHalfX > S) {
        ops.push({ ...base, cx: cx - S, isSeamWrap: true });
      }
    }
  }

  // 点缀复用原 accents
  ops.push(...planAccents(accents, seed, worldAspectRaw, isPlanar, S, primaryDye, accentDye));

  return ops;
}

/** 点缀：shibori-dots 与 ice-crackle（v3/v4 共用，B3 逻辑一字不改） */
function planAccents(
  accents: AccentSpec,
  seed: string,
  worldAspect: number,
  isPlanar: boolean,
  S: number,
  primaryDye: string,
  accentDye: string,
): DrawOp[] {
  const ops: DrawOp[] = [];

  if (accents.kind === "shibori-dots") {
    const dNorm = clamp(accents.density, 0, 0.65) / 0.65;
    const count = Math.round(8 + dNorm * 16);
    const dotRand = seededRandom(hashString(seed + "shibori"));
    for (let i = 0; i < count; i++) {
      const u = dotRand();
      const v = dotRand();
      const [cx, cy] = uvToCanvas(u, v, S);
      const diameter = lerp(0.008, 0.022, dotRand()) * S;
      const rx = diameter / 2;
      const ry = rx / clamp(worldAspect, 0.6, 4.0);
      const alpha = lerp(0.5, 0.85, dotRand());

      ops.push({
        kind: "shibori-dot",
        layer: "accent",
        cx,
        cy,
        rx,
        ry,
        ringColor: primaryDye,
        haloColor: accentDye,
        lineWidth: Math.max(1, rx * 0.15),
        alpha,
        isSeamWrap: false,
      });

      // 跨缝
      if (!isPlanar) {
        if (cx - rx < 0) {
          ops.push({
            kind: "shibori-dot",
            layer: "accent",
            cx: cx + S,
            cy,
            rx,
            ry,
            ringColor: primaryDye,
            haloColor: accentDye,
            lineWidth: Math.max(1, rx * 0.15),
            alpha,
            isSeamWrap: true,
          });
        }
        if (cx + rx > S) {
          ops.push({
            kind: "shibori-dot",
            layer: "accent",
            cx: cx - S,
            cy,
            rx,
            ry,
            ringColor: primaryDye,
            haloColor: accentDye,
            lineWidth: Math.max(1, rx * 0.15),
            alpha,
            isSeamWrap: true,
          });
        }
      }
    }
  } else if (accents.kind === "ice-crackle") {
    const dNorm = clamp(accents.density, 0, 0.65) / 0.65;
    const count = Math.round(6 + dNorm * 18);
    const crackRand = seededRandom(hashString(seed + "crackle"));
    for (let i = 0; i < count; i++) {
      const startU = crackRand();
      const startV = crackRand();
      const length = lerp(0.08, 0.25, crackRand());
      const steps = Math.round(lerp(5, 12, crackRand()));
      const alpha = lerp(0.26, 0.54, crackRand());

      const points: [number, number][] = [];
      let u = startU;
      let v = startV;
      for (let j = 0; j <= steps; j++) {
        const [x, y] = uvToCanvas(u, v, S);
        points.push([x, y]);
        if (j < steps) {
          const du = (crackRand() - 0.5) * (length / steps) / clamp(worldAspect, 0.6, 4.0);
          const dv = (crackRand() - 0.5) * (length / steps);
          u += du;
          v += dv;
        }
      }

      ops.push({
        kind: "stroke-polyline",
        layer: "accent",
        points,
        closed: false,
        strokeColor: primaryDye,
        lineWidth: lerp(0.8, 1.8, crackRand()),
        lineCap: "round",
        lineJoin: "round",
        alpha,
      });
    }
  }

  return ops;
}

function hexWithAlpha(hex: string, alpha: number): string {
  const a = Math.round(clamp(alpha, 0, 1) * 255);
  return `${hex}${a.toString(16).padStart(2, "0")}`;
}

/** 渲染到 Canvas */
export function renderComposition<TImage>(
  ops: readonly DrawOp[],
  ctx: CanvasLike<TImage>,
  spriteGetter?: (motifIndex: number) => TImage | null,
  instanceSpriteGetter?: InstanceSpriteGetter<TImage>
): void {
  for (const op of ops) {
    ctx.save();
    try {
      const alpha = "alpha" in op ? op.alpha : undefined;
      if (alpha !== undefined && alpha !== 1) {
        ctx.globalAlpha = alpha;
      }

      if (op.kind === "fill-rect") {
        applyFill(ctx, op.fill);
        ctx.fillRect(op.x, op.y, op.w, op.h);
      } else if (op.kind === "fill-polygon") {
        ctx.beginPath();
        for (let i = 0; i < op.points.length; i++) {
          const [x, y] = op.points[i];
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        applyFill(ctx, op.fill);
        ctx.fill();
      } else if (op.kind === "radial-disc") {
        const grad = ctx.createRadialGradient(op.cx, op.cy, 0, op.cx, op.cy, op.ry);
        for (const stop of op.stops) {
          grad.addColorStop(stop.offset, stop.color);
        }
        ctx.fillStyle = grad;
        ctx.save();
        ctx.translate(op.cx, op.cy);
        ctx.scale(op.rx / op.ry, 1);
        ctx.beginPath();
        ctx.arc(0, 0, op.ry, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (op.kind === "motif-sprite") {
        const sprite = spriteGetter ? spriteGetter(op.motifIndex) : null;
        ctx.translate(op.cx, op.cy);
        ctx.scale(op.rx / op.ry, 1);
        ctx.rotate(op.rotationRad);
        if (op.mirror) {
          ctx.scale(-1, 1);
        }

        if (sprite) {
          ctx.drawImage(sprite, -op.ry, -op.ry, 2 * op.ry, 2 * op.ry);
        } else {
          // 兜底水晕团花
          const fallbackGrad = ctx.createRadialGradient(0, 0, 0.06 * op.ry, 0, 0, op.ry);
          fallbackGrad.addColorStop(0, op.fallbackPrimary);
          fallbackGrad.addColorStop(0.6, op.fallbackAccent);
          fallbackGrad.addColorStop(1, hexWithAlpha(op.fallbackAccent, 0));
          ctx.fillStyle = fallbackGrad;
          ctx.beginPath();
          ctx.arc(0, 0, op.ry, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (op.kind === "motif-instance") {
        const hit = instanceSpriteGetter
          ? instanceSpriteGetter({
              instanceId: op.instanceId,
              assetId: op.assetId,
              recolor: op.recolor,
              dyeDepth: op.dyeDepth,
            })
          : null;

        // 矩阵顺序严禁颠倒：translate → scale(1/worldAspect,1) → rotate → mirror
        ctx.translate(op.cx, op.cy);
        ctx.scale(1 / op.worldAspect, 1);
        ctx.rotate(op.rotationRad);
        if (op.mirror) {
          ctx.scale(-1, 1);
        }

        if (hit) {
          const effAspect = hit.height > 0 ? clamp(hit.width / hit.height, 0.1, 10) : op.aspectRatio;
          const halfW = op.ry * effAspect;
          ctx.globalAlpha = op.recolor ? 1 : op.dyeDepth;
          ctx.drawImage(hit.image, -halfW, -op.ry, 2 * halfW, 2 * op.ry);
        } else {
          // 兜底水晕团花
          const fallbackGrad = ctx.createRadialGradient(0, 0, 0.06 * op.ry, 0, 0, op.ry);
          fallbackGrad.addColorStop(0, op.fallbackPrimary);
          fallbackGrad.addColorStop(0.6, op.fallbackAccent);
          fallbackGrad.addColorStop(1, hexWithAlpha(op.fallbackAccent, 0));
          ctx.fillStyle = fallbackGrad;
          ctx.beginPath();
          ctx.arc(0, 0, op.ry, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (op.kind === "shibori-dot") {
        ctx.save();
        ctx.translate(op.cx, op.cy);
        ctx.scale(op.rx / op.ry, 1);

        // 柔晕
        const haloGrad = ctx.createRadialGradient(0, 0, op.ry * 0.5, 0, 0, op.ry);
        haloGrad.addColorStop(0, hexWithAlpha(op.haloColor, 0.3));
        haloGrad.addColorStop(1, hexWithAlpha(op.haloColor, 0));
        ctx.fillStyle = haloGrad;
        ctx.beginPath();
        ctx.arc(0, 0, op.ry, 0, Math.PI * 2);
        ctx.fill();

        // 空心环
        ctx.strokeStyle = op.ringColor;
        ctx.lineWidth = op.lineWidth;
        ctx.beginPath();
        ctx.arc(0, 0, op.ry * 0.6, 0, Math.PI * 2);
        ctx.stroke();

        ctx.restore();
      } else if (op.kind === "stroke-polyline") {
        ctx.strokeStyle = op.strokeColor;
        ctx.lineWidth = op.lineWidth;
        if (op.lineCap) ctx.lineCap = op.lineCap;
        if (op.lineJoin) ctx.lineJoin = op.lineJoin;
        ctx.beginPath();
        for (let i = 0; i < op.points.length; i++) {
          const [x, y] = op.points[i];
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        if (op.closed) ctx.closePath();
        ctx.stroke();
      }
    } finally {
      ctx.restore();
    }
  }
}

function applyFill<TImage>(ctx: CanvasLike<TImage>, fill: PaintFillSpec): void {
  if (fill.kind === "solid") {
    ctx.fillStyle = fill.color;
  } else if (fill.kind === "linear") {
    const grad = ctx.createLinearGradient(fill.x0, fill.y0, fill.x1, fill.y1);
    for (const stop of fill.stops) {
      grad.addColorStop(stop.offset, stop.color);
    }
    ctx.fillStyle = grad;
  } else if (fill.kind === "radial") {
    const grad = ctx.createRadialGradient(fill.x0, fill.y0, fill.r0, fill.x1, fill.y1, fill.r1);
    for (const stop of fill.stops) {
      grad.addColorStop(stop.offset, stop.color);
    }
    ctx.fillStyle = grad;
  }
}

/** 一次性合成（浏览器 Canvas） */
export function composePlacementCanvas(
  placement: PlacementSpec,
  ctx: CompositionContext,
  canvas2d: CanvasRenderingContext2D,
  spriteGetter?: (motifIndex: number) => HTMLCanvasElement | null,
  instanceSpriteGetter?: InstanceSpriteGetter<HTMLCanvasElement>
): void {
  const ops = planComposition(placement, ctx);
  renderComposition(ops, canvas2d, spriteGetter, instanceSpriteGetter);
}

/** 清空缓存（浏览器端） */
export function clearComposerCaches(): void {
  // 浏览器端实现：清理 LRU 精灵缓存、释放 scratch canvas
  // 本模块纯逻辑，缓存由外层管理
}
