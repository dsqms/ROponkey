"use client";

import { useRef, useEffect, useState } from "react";
import type { CarrierId } from "@/lib/data/carriers";
import type { StyleShape } from "@/lib/data/styles";
import type { PlacementSpec } from "@/lib/types/placement";
import { isPlacementV4 } from "@/lib/types/placement";
import { paletteMap } from "@/lib/data/palettes";
import {
  composePlacementCanvas,
  extractMotifDensityMask,
  extractInstanceRecolorMask,
  tintDensityMask,
  SPRITE_SIZE,
  INSTANCE_SPRITE_MAX_SIZE,
  type DensityMask,
  type InstanceSprite,
  type InstanceSpriteGetter,
} from "./placement-composer";
import { resolveUvWindow } from "./uv-window";

/**
 * 合成 Canvas 的输入（从 store 中选取）
 */
export interface ComposedCanvasInput {
  /** 是否启用（placementMode === "composed"） */
  enabled: boolean;
  /** 构图数据 */
  placement: PlacementSpec | null;
  /** 色谱 ID（从 paletteMap 取 clothTint/colors） */
  paletteId: string;
  /** 载体 ID */
  carrierId: CarrierId;
  /** 款式形状（用于 UV 窗口计算） */
  style?: StyleShape;
  /** 模型包围盒（用于 UV 窗口计算，可选） */
  modelBounds?: { u0?: number; v0?: number; uSpan?: number; vSpan?: number; worldAspect?: number; size?: [number, number, number] } | null;
  /** 随机种子 */
  seed: string;
  /** 高定主纹 URL（null 时 composer 内部走水彩兜底） */
  motifUrl: string | null;
  /** Canvas 尺寸，默认 1024 */
  size?: number;
  /** 匿名 anon_* dataUrl 映射，缺省拼 /api/media/<assetId> */
  assetUrlMap?: Readonly<Record<string, string>>;
  /** 素材宽高比映射（供跨缝规划预知） */
  assetAspectMap?: Readonly<Record<string, number>>;
}

/**
 * 合成 Canvas hook 返回值
 */
export interface ComposedCanvasResult {
  /** 合成后的 Canvas（enabled=false 或无数据时为 null） */
  canvas: HTMLCanvasElement | null;
  /** 重绘版本号（依赖变化时递增） */
  version: number;
  /** 世界空间纵横比（透出给外层，用于预览裁剪） */
  worldAspect: number;
  /** 错误信息（任何异常捕获到此，不抛给渲染树） */
  error: string | null;
}

/** LRU 缓存项 */
interface CacheEntry<T> {
  key: string;
  value: T;
  lastUsed: number;
}

/** LRU 缓存管理器 */
export class LruCache<T> {
  private entries: CacheEntry<T>[] = [];

  constructor(private maxSize: number) {}

  get(key: string): T | undefined {
    const idx = this.entries.findIndex((e) => e.key === key);
    if (idx === -1) return undefined;
    this.entries[idx].lastUsed = Date.now();
    return this.entries[idx].value;
  }

  set(key: string, value: T): void {
    const idx = this.entries.findIndex((e) => e.key === key);
    if (idx !== -1) {
      this.entries[idx].value = value;
      this.entries[idx].lastUsed = Date.now();
      return;
    }
    this.entries.push({ key, value, lastUsed: Date.now() });
    if (this.entries.length > this.maxSize) {
      // 淘汰最久未用
      this.entries.sort((a, b) => a.lastUsed - b.lastUsed);
      const evicted = this.entries.shift();
      // 如果是 canvas，释放资源（Node 单测环境无 HTMLCanvasElement，加守卫）
      if (evicted && typeof HTMLCanvasElement !== "undefined" && evicted.value instanceof HTMLCanvasElement) {
        evicted.value.width = 0;
        evicted.value.height = 0;
      }
    }
  }

  clear(): void {
    for (const entry of this.entries) {
      if (typeof HTMLCanvasElement !== "undefined" && entry.value instanceof HTMLCanvasElement) {
        entry.value.width = 0;
        entry.value.height = 0;
      }
    }
    this.entries = [];
  }
}

/**
 * 合成 Canvas hook（浏览器端专用，SSR 安全）
 *
 * 核心特性：
 * - enabled=false 返回 canvas:null（零开销）
 * - 单 Canvas 实例（useRef）
 * - RAF 合并同帧连续变化
 * - 精灵 LRU 缓存（L1：DensityMask ≤ 6，L2：tinted canvas ≤ 18）
 * - 颜色变化只重跑 tintDensityMask，不解码原图
 * - 任何异常捕获到 error，不抛给渲染树
 */
export function useComposedCanvas(input: ComposedCanvasInput): ComposedCanvasResult {
  const {
    enabled,
    placement,
    paletteId,
    carrierId,
    style,
    modelBounds,
    seed,
    motifUrl,
    size = 1024,
    assetUrlMap,
    assetAspectMap,
  } = input;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [version, setVersion] = useState(0);
  const [worldAspect, setWorldAspect] = useState(1.0);
  const [error, setError] = useState<string | null>(null);

  // LRU 缓存（L1：密度掩码，L2：染色精灵，L3：v4 实例精灵）
  const maskCacheRef = useRef<LruCache<DensityMask>>(new LruCache(6));
  const spriteCacheRef = useRef<LruCache<HTMLCanvasElement>>(new LruCache(18));
  const instanceSpriteCacheRef = useRef<LruCache<HTMLCanvasElement>>(new LruCache(32));
  const instanceInflightRef = useRef<Set<string>>(new Set());
  const rafIdRef = useRef<number | null>(null);
  /** 精灵异步解码完成后，用它触发一次真正的重合成（setVersion 不会重跑 effect） */
  const redrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    // SSR 守卫
    if (typeof document === "undefined") return;

    // 初始化 canvas
    if (!canvasRef.current) {
      canvasRef.current = document.createElement("canvas");
      canvasRef.current.width = size;
      canvasRef.current.height = size;
    } else if (canvasRef.current.width !== size || canvasRef.current.height !== size) {
      canvasRef.current.width = size;
      canvasRef.current.height = size;
    }

    // 取消上一次等待中的 RAF
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    // 不启用或无数据时跳过
    if (!enabled || !placement) {
      setError(null);
      return;
    }

    // RAF 合并同帧变化
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      try {
        planComposition();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(`合成失败：${msg}`);
      }
    });

    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [enabled, placement, paletteId, carrierId, style, modelBounds, seed, motifUrl, size, assetUrlMap, assetAspectMap]);

  /**
   * 执行合成计划（内部调用 composePlacementCanvas）
   */
  function planComposition(): void {
    if (!canvasRef.current || !placement) return;

    // 解析色谱
    const palette = paletteMap[paletteId];
    if (!palette) {
      setError(`未知色谱：${paletteId}`);
      return;
    }

    // 计算 worldAspect
    const uvWindow = resolveUvWindow(carrierId, style, modelBounds ?? undefined);
    const aspect = uvWindow.worldAspect;
    setWorldAspect(aspect);

    // 合成
    const ctx2d = canvasRef.current.getContext("2d");
    if (!ctx2d) {
      setError("无法获取 2D 上下文");
      return;
    }

    ctx2d.clearRect(0, 0, size, size);

    const baseCtx = {
      carrierId,
      size,
      seed,
      palette,
      bounds: uvWindow,
    };

    if (isPlacementV4(placement)) {
      // v4：多素材实例 → 实例精灵 getter + 素材宽高比
      const instanceSpriteGetter = buildInstanceSpriteGetter(palette.colors[1], palette.colors[2]);
      composePlacementCanvas(
        placement,
        { ...baseCtx, assetAspectRatios: assetAspectMap },
        ctx2d,
        undefined,
        instanceSpriteGetter
      );
    } else {
      // v3：单主纹 → motifUrl 精灵 getter
      const spriteGetter = (motifIndex: number): HTMLCanvasElement | null => {
        if (!motifUrl) return null;

        // L2 缓存键：motifUrl + paletteId + motif[i].dyeDepth
        const motifNode = placement.motifs[motifIndex];
        if (!motifNode) return null;

        const dyeDepth = motifNode.dyeDepth;
        const spriteKey = `${motifUrl}|${paletteId}|${dyeDepth.toFixed(3)}`;

        // 命中 L2
        let sprite = spriteCacheRef.current.get(spriteKey);
        if (sprite) return sprite;

        // 未命中，查 L1（DensityMask）
        const maskKey = motifUrl;
        let mask = maskCacheRef.current.get(maskKey);

        if (!mask) {
          // L1 也未命中，同步返回 null（异步解码后下次生效）
          loadMotifAsync(motifUrl, maskKey);
          return null;
        }

        // L1 命中，重跑 tintDensityMask
        const [primary, accent] = [palette.colors[1], palette.colors[2]];
        const tinted = tintDensityMask(mask, primary, accent, dyeDepth);

        // 渲染到 canvas
        sprite = document.createElement("canvas");
        sprite.width = SPRITE_SIZE;
        sprite.height = SPRITE_SIZE;
        const ctx = sprite.getContext("2d");
        if (!ctx) return null;

        const imgData = ctx.createImageData(tinted.width, tinted.height);
        imgData.data.set(tinted.data);
        ctx.putImageData(imgData, 0, 0);

        // 写入 L2
        spriteCacheRef.current.set(spriteKey, sprite);
        return sprite;
      };

      composePlacementCanvas(placement, baseCtx, ctx2d, spriteGetter);
    }

    setVersion((v) => v + 1);
    setError(null);
  }

  /** 构建 v4 实例精灵 getter（按实例取已解码/已重染精灵） */
  function buildInstanceSpriteGetter(primaryDye: string, accentDye: string): InstanceSpriteGetter<HTMLCanvasElement> {
    return (req): InstanceSprite<HTMLCanvasElement> | null => {
      const url = assetUrlMap?.[req.assetId] ?? `/api/media/${req.assetId}`;
      const cacheKey = req.recolor
        ? `${req.assetId}|recolor|${paletteId}|${req.dyeDepth.toFixed(3)}`
        : `${req.assetId}|raw`;

      const sprite = instanceSpriteCacheRef.current.get(cacheKey);
      if (!sprite) {
        loadInstanceSprite(url, req.recolor, req.dyeDepth, cacheKey, primaryDye, accentDye);
        return null;
      }
      return { image: sprite, width: sprite.width, height: sprite.height };
    };
  }

  /** 异步解码 v4 实例素材 → 等比缩放到最长边 ≤512（保留真实宽高，勿强压正方形） */
  function loadInstanceSprite(
    url: string,
    recolor: boolean,
    dyeDepth: number,
    cacheKey: string,
    primaryDye: string,
    accentDye: string,
  ): void {
    if (instanceInflightRef.current.has(cacheKey)) return;
    instanceInflightRef.current.add(cacheKey);

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const maxSide = INSTANCE_SPRITE_MAX_SIZE;
        const nw = img.naturalWidth || img.width || 1;
        const nh = img.naturalHeight || img.height || 1;
        const longSide = Math.max(nw, nh);
        const ratio = longSide > maxSide ? maxSide / longSide : 1;
        const cw = Math.max(1, Math.round(nw * ratio));
        const ch = Math.max(1, Math.round(nh * ratio));

        const scratch = document.createElement("canvas");
        scratch.width = cw;
        scratch.height = ch;
        const ctx = scratch.getContext("2d");
        if (!ctx) {
          instanceInflightRef.current.delete(cacheKey);
          return;
        }

        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);

        let sprite = scratch;
        if (recolor) {
          const raw = ctx.getImageData(0, 0, cw, ch);
          const mask = extractInstanceRecolorMask({
            width: cw,
            height: ch,
            data: new Uint8ClampedArray(raw.data),
          });
          const tinted = tintDensityMask(mask, primaryDye, accentDye, dyeDepth);
          const tintedCanvas = document.createElement("canvas");
          tintedCanvas.width = cw;
          tintedCanvas.height = ch;
          const tctx = tintedCanvas.getContext("2d");
          if (!tctx) {
            instanceInflightRef.current.delete(cacheKey);
            return;
          }
          const imgData = tctx.createImageData(cw, ch);
          imgData.data.set(tinted.data);
          tctx.putImageData(imgData, 0, 0);
          sprite = tintedCanvas;
        }

        instanceSpriteCacheRef.current.set(cacheKey, sprite);

        // 触发真正的重合成
        setVersion((v) => v + 1);
        redrawRef.current?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(`实例精灵解码失败：${msg}`);
      } finally {
        instanceInflightRef.current.delete(cacheKey);
      }
    };
    img.onerror = () => {
      instanceInflightRef.current.delete(cacheKey);
      setError(`实例精灵加载失败：${url}`);
    };
    img.src = url;
  }

  // 每次渲染都把最新的闭包登记进来：异步解码回调里调用它，用的是当前 palette/placement
  redrawRef.current = planComposition;

  /**
   * 异步加载主纹图并提取密度掩码（L1）
   */
  function loadMotifAsync(url: string, maskKey: string): void {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        // 解码到 scratch canvas
        const scratch = document.createElement("canvas");
        scratch.width = SPRITE_SIZE;
        scratch.height = SPRITE_SIZE;
        const ctx = scratch.getContext("2d");
        if (!ctx) return;

        ctx.clearRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
        ctx.drawImage(img, 0, 0, SPRITE_SIZE, SPRITE_SIZE);
        const rawImgData = ctx.getImageData(0, 0, SPRITE_SIZE, SPRITE_SIZE);
        const imgData = {
          width: rawImgData.width,
          height: rawImgData.height,
          data: new Uint8ClampedArray(rawImgData.data),
        };

        // 提取密度掩码
        const mask = extractMotifDensityMask({
          width: imgData.width,
          height: imgData.height,
          data: imgData.data,
        });

        // 写入 L1
        maskCacheRef.current.set(maskKey, mask);

        // 触发纹理版本号（让 three 侧 needsUpdate），并**真正重跑一次合成**：
        // 之前的实现只 setVersion，而 version 不在 effect 依赖里，导致
        // 「AI 生成高定主纹」解码完成后画布仍是上一帧（用户看不到新主纹）。
        setVersion((v) => v + 1);
        redrawRef.current?.();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(`精灵解码失败：${msg}`);
      }
    };
    img.onerror = () => {
      setError(`精灵加载失败：${url}`);
    };
    img.src = url;
  }

  // 返回结果
  if (!enabled) {
    return { canvas: null, version: 0, worldAspect: 1.0, error: null };
  }

  return {
    canvas: canvasRef.current,
    version,
    worldAspect,
    error,
  };
}
