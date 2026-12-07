/**
 * 拖拽预览投影（纯逻辑，零 React/DOM 依赖，Node 可测）。
 *
 * 职责：在「已合成的画布」之上，把一枚待落下的纹样精灵按落点 UV 叠绘出来，
 * 供用户拖拽时实时看到「这枚纹样会落在哪、多大、怎么转」。
 *
 * 关键约定：
 * - 本函数每次调用都从「底布 clothTint + committedImage」重建画面，因此
 *   committedImage 必须是**未叠加预览**的干净合成帧（由调用方在拖拽开始前快照）。
 * - hit === null 时只还原 committedImage，等于完全撤销预览。
 * - 精灵按 planCompositionV4 的实例矩阵顺序：translate → scale(1/worldAspect,1)
 *   → rotate → (mirror? scale(-1,1))，宽高按 aspectRatio 推导，不压成正方形。
 */

import type { CanvasLike } from "./canvas-like";
import { uvToCanvas } from "./placement-composer";

/** 靛青（与 indigo 主染一致） */
const PREVIEW_STROKE_COLOR = "#1E3A5F";

export interface DragPreviewSprite<TImage> {
  image: TImage;
  aspectRatio: number;
}

export interface DragPreviewOptions {
  size?: number;
  scale?: number;
  rotationDeg?: number;
  mirror?: boolean;
  worldAspect: number;
  uvMode: "cyl" | "planar";
}

export function renderDragPreviewOverlay<TImage>(
  targetCtx: CanvasLike<TImage>,
  committedImage: TImage | null,
  clothTint: string,
  hit: { u: number; v: number } | null,
  sprite: DragPreviewSprite<TImage> | null,
  opts: DragPreviewOptions,
): void {
  const size = opts.size ?? 1024;
  const scale = opts.scale ?? 0.32;
  const rotationDeg = opts.rotationDeg ?? 0;
  const mirror = opts.mirror ?? false;
  const worldAspect =
    Number.isFinite(opts.worldAspect) && opts.worldAspect > 0 ? opts.worldAspect : 1;

  // 1. 从干净底布开始
  targetCtx.clearRect(0, 0, size, size);
  targetCtx.fillStyle = clothTint;
  targetCtx.fillRect(0, 0, size, size);

  // 2. 还原已提交的合成帧
  if (committedImage) {
    targetCtx.drawImage(committedImage, 0, 0, size, size);
  }

  // 3. 无命中或无精灵 → 只还原，等于完全撤销预览
  if (!hit || !sprite) return;

  const ry = 0.5 * scale * size;
  const aspect =
    Number.isFinite(sprite.aspectRatio) && sprite.aspectRatio > 0 ? sprite.aspectRatio : 1;
  const halfW = ry * aspect;
  const rotationRad = (rotationDeg * Math.PI) / 180;
  const [cx, cy] = uvToCanvas(hit.u, hit.v, size);

  const drawSpriteAt = (centerX: number, centerY: number): void => {
    targetCtx.save();
    targetCtx.translate(centerX, centerY);
    targetCtx.scale(1 / worldAspect, 1);
    targetCtx.rotate(rotationRad);
    if (mirror) {
      targetCtx.scale(-1, 1);
    }
    targetCtx.globalAlpha = 0.78;
    targetCtx.drawImage(sprite.image, -halfW, -ry, 2 * halfW, 2 * ry);
    targetCtx.restore();
  };

  drawSpriteAt(cx, cy);

  // 柱面跨缝副本：旋转后 X 轴投影半宽越界即补 ±size
  if (opts.uvMode === "cyl") {
    const boundHalfX =
      (Math.abs(halfW * Math.cos(rotationRad)) + Math.abs(ry * Math.sin(rotationRad))) /
      worldAspect;
    if (cx - boundHalfX < 0) {
      drawSpriteAt(cx + size, cy);
    }
    if (cx + boundHalfX > size) {
      drawSpriteAt(cx - size, cy);
    }
  }

  // 落点提示圈：2px 靛青虚线圆
  targetCtx.save();
  targetCtx.strokeStyle = PREVIEW_STROKE_COLOR;
  targetCtx.lineWidth = 2;
  targetCtx.setLineDash([6, 6]);
  targetCtx.beginPath();
  targetCtx.arc(cx, cy, ry, 0, Math.PI * 2);
  targetCtx.stroke();
  targetCtx.setLineDash([]);
  targetCtx.restore();
}
