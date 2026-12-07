/**
 * 拖拽纯逻辑模块：长按判定 + UV 归一化拾取出口。
 *
 * 本模块零依赖 React / three / DOM，可被 Node 测试脚本直接 import。
 * 职责：
 * 1. normalizeHitUv —— 把 three 射线求交返回的原始 UV（rawUv）映射到
 *    resolveUvWindow 给出的 UV 窗口内，得到纹样落点用的 [0,1] 归一化坐标。
 * 2. createLongPressTracker —— 区分「点一下」与「按住不动」的纯状态机，
 *    供拖拽落料等交互在按下后延迟确认是否进入拖拽。
 */

/** 长按判定阈值：按下后多少毫秒算「按住」 */
export const LONG_PRESS_MS = 240;

/** 未激活前的最大允许位移：超过即取消长按（判定为滑动） */
export const CANCEL_MOVE_PX = 8;

/** UV 窗口的纯数据形状（与 uv-window 的 UvWindowMetrics 结构兼容） */
export type UvWindowLike = {
  u0: number;
  v0: number;
  uSpan: number;
  vSpan: number;
  uvMode: "cyl" | "planar";
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * 把射线求交的原始 UV 归一化到 UV 窗口内。
 *
 * - uSpan / vSpan 非有限或 ≤0 时按 1 处理，退化窗口不产生 NaN；
 * - cyl（柱面）u 环绕：`(((x - u0) / uSpan) % 1 + 1) % 1`，跨接缝负数也回绕到 [0,1)；
 * - planar（平面）u 钳制到 [0,1]；
 * - v 恒 clamp 到 [0,1]。
 */
export function normalizeHitUv(
  rawUv: { x: number; y: number },
  win: UvWindowLike,
): { u: number; v: number } {
  const uSpan = Number.isFinite(win.uSpan) && win.uSpan > 0 ? win.uSpan : 1;
  const vSpan = Number.isFinite(win.vSpan) && win.vSpan > 0 ? win.vSpan : 1;

  const ru = (rawUv.x - win.u0) / uSpan;
  const rv = (rawUv.y - win.v0) / vSpan;

  const u = win.uvMode === "cyl" ? ((ru % 1) + 1) % 1 : clamp(ru, 0, 1);
  const v = clamp(rv, 0, 1);

  return { u: round4(u), v: round4(v) };
}

export type LongPressState = "idle" | "pending" | "dragging" | "cancelled";

export interface LongPressTracker {
  pointerDown(e: { pointerId: number; clientX: number; clientY: number }): void;
  pointerMove(e: {
    pointerId: number;
    clientX: number;
    clientY: number;
  }): "idle" | "cancelled" | "dragging";
  pointerUp(): { wasDragging: boolean };
  cancel(): void;
}

/**
 * 长按状态机：
 * - 只认首个 pointerId，后续指针忽略；
 * - 按下起 setTimeout(LONG_PRESS_MS)，到点调用 onActivate 且进入 dragging；
 * - 未激活前位移 > CANCEL_MOVE_PX 取消；
 * - pointerUp 返回 { wasDragging } 并复位；
 * - cancel() 幂等。
 */
export function createLongPressTracker(
  onActivate: (pt: { clientX: number; clientY: number }) => void,
): LongPressTracker {
  let pointerId: number | null = null;
  let downX = 0;
  let downY = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state: LongPressState = "idle";

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reset = () => {
    clearTimer();
    pointerId = null;
    state = "idle";
  };

  return {
    pointerDown(e) {
      // 只认首个指针
      if (pointerId !== null) return;
      pointerId = e.pointerId;
      downX = e.clientX;
      downY = e.clientY;
      state = "pending";
      timer = setTimeout(() => {
        timer = null;
        if (state !== "pending") return;
        state = "dragging";
        onActivate({ clientX: downX, clientY: downY });
      }, LONG_PRESS_MS);
    },
    pointerMove(e) {
      if (e.pointerId !== pointerId) return "idle";
      if (state === "dragging") return "dragging";
      if (state === "cancelled") return "cancelled";
      if (state === "pending") {
        const dx = e.clientX - downX;
        const dy = e.clientY - downY;
        if (Math.hypot(dx, dy) > CANCEL_MOVE_PX) {
          clearTimer();
          state = "cancelled";
          return "cancelled";
        }
        return "idle";
      }
      return "idle";
    },
    pointerUp() {
      const wasDragging = state === "dragging";
      reset();
      return { wasDragging };
    },
    cancel() {
      reset();
    },
  };
}
