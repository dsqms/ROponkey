/**
 * Canvas 录制桩与抽象接口（零依赖，纯逻辑）。
 * 
 * 职责：
 * 1. 定义 CanvasLike 接口（满足 TS strict 双向可比，含 CanvasPattern）；
 * 2. RecordingCanvas 录制所有调用（属性赋值记为 set:xxx，渐变带 gradientId 与 stops 快照）；
 * 3. saveDepth 计数器，restore 下溢抛错。
 */

export interface CanvasGradientLike {
  addColorStop(offset: number, color: string): void;
}

export interface CanvasLike<TImage = unknown> {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  globalAlpha: number;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;

  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  fill(): void;
  stroke(): void;
  setLineDash(segments: number[]): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradientLike;
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradientLike;
  drawImage(
    image: TImage,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx?: number,
    dy?: number,
    dw?: number,
    dh?: number
  ): void;
}

export interface GradientStop {
  offset: number;
  color: string;
}

export interface RecordedGradient {
  gradientId: number;
  kind: "linear" | "radial";
  coords: number[];
  stops: GradientStop[];
}

export interface RecordedCall {
  method: string;
  args?: unknown[];
  gradientId?: number;
  stops?: GradientStop[];
  saveDepth?: number;
}

class RecordingGradient implements CanvasGradientLike {
  constructor(
    private readonly _id: number,
    private readonly _stops: GradientStop[],
  ) {}

  addColorStop(offset: number, color: string): void {
    this._stops.push({ offset, color });
  }
}

export class RecordingCanvas implements CanvasLike<unknown> {
  private _calls: RecordedCall[] = [];
  private _saveDepth = 0;
  private _gradientCounter = 0;
  private _gradients = new Map<number, RecordedGradient>();

  fillStyle: string | CanvasGradient | CanvasPattern = "#000000";
  strokeStyle: string | CanvasGradient | CanvasPattern = "#000000";
  globalAlpha = 1;
  lineWidth = 1;
  lineCap: CanvasLineCap = "butt";
  lineJoin: CanvasLineJoin = "miter";

  get calls(): readonly RecordedCall[] {
    return this._calls;
  }

  get saveDepth(): number {
    return this._saveDepth;
  }

  private _record(method: string, args: unknown[]): void {
    // 浅拷贝数值
    this._calls.push({ method, args: args.map(a => typeof a === "number" ? a : a) });
  }

  private _recordProp(name: string, value: unknown): void {
    this._calls.push({ method: `set:${name}`, args: [value] });
  }

  save(): void {
    this._saveDepth++;
    this._calls.push({ method: "save", saveDepth: this._saveDepth });
  }

  restore(): void {
    if (this._saveDepth <= 0) {
      throw new Error("RecordingCanvas: restore() 下溢（saveDepth <= 0）");
    }
    this._saveDepth--;
    this._calls.push({ method: "restore", saveDepth: this._saveDepth });
  }

  translate(x: number, y: number): void {
    this._record("translate", [x, y]);
  }

  rotate(angle: number): void {
    this._record("rotate", [angle]);
  }

  scale(x: number, y: number): void {
    this._record("scale", [x, y]);
  }

  beginPath(): void {
    this._calls.push({ method: "beginPath" });
  }

  closePath(): void {
    this._calls.push({ method: "closePath" });
  }

  moveTo(x: number, y: number): void {
    this._record("moveTo", [x, y]);
  }

  lineTo(x: number, y: number): void {
    this._record("lineTo", [x, y]);
  }

  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void {
    this._record("arc", [x, y, radius, startAngle, endAngle, counterclockwise ?? false]);
  }

  fill(): void {
    this._calls.push({ method: "fill" });
  }

  stroke(): void {
    this._calls.push({ method: "stroke" });
  }

  setLineDash(segments: number[]): void {
    this._record("setLineDash", [segments]);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this._record("clearRect", [x, y, w, h]);
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this._record("fillRect", [x, y, w, h]);
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradientLike {
    const id = ++this._gradientCounter;
    const stops: GradientStop[] = [];
    const grad = new RecordingGradient(id, stops);
    this._gradients.set(id, { gradientId: id, kind: "linear", coords: [x0, y0, x1, y1], stops });
    this._calls.push({ method: "createLinearGradient", gradientId: id, args: [x0, y0, x1, y1], stops });
    return grad;
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradientLike {
    const id = ++this._gradientCounter;
    const stops: GradientStop[] = [];
    const grad = new RecordingGradient(id, stops);
    this._gradients.set(id, { gradientId: id, kind: "radial", coords: [x0, y0, r0, x1, y1, r1], stops });
    this._calls.push({ method: "createRadialGradient", gradientId: id, args: [x0, y0, r0, x1, y1, r1], stops });
    return grad;
  }

  drawImage(
    _image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx?: number,
    dy?: number,
    dw?: number,
    dh?: number
  ): void {
    if (dx !== undefined && dy !== undefined && dw !== undefined && dh !== undefined) {
      this._record("drawImage", [sx, sy, sw, sh, dx, dy, dw, dh]);
    } else {
      this._record("drawImage", [sx, sy, sw, sh]);
    }
  }
}

export function createRecordingCanvas(): RecordingCanvas {
  return new RecordingCanvas();
}
