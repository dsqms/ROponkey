import { hashString, seededRandom } from "@/lib/utils";

/**
 * 冰裂纹（蜡缬开片）程序化生成。移植自 CSQN「瓷韵数绎」的开片算法，按扎染改写过：
 *
 * 原算法是给瓷器釉面用的——竖直方向锁死控制点、主裂向下张口、旁生短枝，
 * 模拟釉层沿成型方向开裂。蜡缬的裂纹成因不同但形态同源：蜡层是脆的，
 * 折叠、揉搓时沿折痕开裂，染液顺着裂隙渗进去，脱蜡后留下成组的细裂，
 * 走向大体顺着布面受力方向（多为纵），并带分叉。所以保留「主干纵向 + 短枝分叉」
 * 这一形态骨架，把「釉色沉入裂纹」换成「靛蓝沿裂缝渗色」，其余按布料重写：
 *
 *   - 主轴不一定竖直，按 vertical 概率在纵横之间取，避免整幅过于整齐；
 *   - 每一步都带一次小角度偏折（±0.28 rad），裂纹因此是缓弯而不是折线；
 *   - 短枝从主干中段生出，比主干更细更短，方向夹角 20°–70°；
 *   - 线宽随条数递减：蜡厚 → 裂得少而粗；蜡薄 → 裂得多而细（与调参面板同一口径）。
 *
 * 全部随机走外部注入的 rand（默认按 seed 播种），所以同一件作品每次渲染结果一致。
 */

export interface CracklePoint {
  x: number;
  y: number;
}

export interface CrackleStroke {
  points: CracklePoint[];
  width: number;
  /** 是否为从主干分出的短枝（渲染一致，标记出来便于调参与断言） */
  branch?: boolean;
}

export interface CrackleOptions {
  /** 画布边长，坐标按这个尺寸分布 */
  size?: number;
  /** 主裂条数 */
  count?: number;
  /** 主裂中「偏纵向」的比例 0–1 */
  vertical?: number;
  /** 每条主裂生出短枝的概率 0–1 */
  branch?: number;
  /** 基准线宽（@size=1024） */
  width?: number;
  /** 随机源；不传则用 seed 自己播种 */
  rand?: () => number;
  seed?: string | number;
}

/**
 * 生成裂纹折线集合。
 *
 * 坐标系原点在左上，y 轴向下；不做越界裁剪，交给画布裁。
 */
export function crackleStrokes(options: CrackleOptions = {}): CrackleStroke[] {
  const size = options.size ?? 1024;
  const count = Math.max(0, Math.round(options.count ?? 26));
  const vertical = Math.min(1, Math.max(0, options.vertical ?? 0.72));
  const branchChance = Math.min(1, Math.max(0, options.branch ?? 0.55));
  const baseWidth = options.width ?? 1.6;
  const rand =
    options.rand ??
    seededRandom(hashString(String(options.seed ?? "bai-zha-ran-crackle")));

  const strokes: CrackleStroke[] = [];
  const segment = size * 0.052;
  // 蜡厚则裂少而粗，蜡薄则裂多而细：条数越多，线整体越细
  const widthScale = Math.min(1.35, Math.max(0.5, Math.sqrt(30 / Math.max(count, 1))));

  for (let i = 0; i < count; i += 1) {
    const alongY = rand() < vertical;
    let x = rand() * size;
    let y = rand() * size;

    // 主轴：纵向时 x 分量小，横向时 y 分量小
    let dirX: number;
    let dirY: number;
    if (alongY) {
      dirX = (rand() - 0.5) * 0.45;
      dirY = rand() < 0.5 ? -1 : 1;
    } else {
      dirX = rand() < 0.5 ? -1 : 1;
      dirY = (rand() - 0.5) * 0.45;
    }
    const norm = Math.hypot(dirX, dirY) || 1;
    dirX /= norm;
    dirY /= norm;

    const steps = 5 + Math.floor(rand() * 5);
    const points: CracklePoint[] = [{ x, y }];

    for (let s = 0; s < steps; s += 1) {
      // 缓弯：每步转一点点，裂纹才不会像折尺
      const turn = (rand() - 0.5) * 0.56;
      const cos = Math.cos(turn);
      const sin = Math.sin(turn);
      const nextX = dirX * cos - dirY * sin;
      const nextY = dirX * sin + dirY * cos;
      dirX = nextX;
      dirY = nextY;

      const stepLength = segment * (0.7 + rand() * 0.8);
      x += dirX * stepLength;
      y += dirY * stepLength;
      points.push({ x, y });
    }

    strokes.push({ points, width: baseWidth * widthScale * (0.62 + rand() * 0.86) });

    // 短枝：从主干中段分出去，只长两三步，方向与主干岔开
    if (rand() < branchChance && points.length >= 4) {
      const from = points[1 + Math.floor(rand() * (points.length - 2))];
      const spread = 0.36 + rand() * 0.9; // 20°–70°
      const side = rand() < 0.5 ? -1 : 1;
      const angle = Math.atan2(dirY, dirX) + spread * side;
      let bx = from.x;
      let by = from.y;
      let bdx = Math.cos(angle);
      let bdy = Math.sin(angle);
      const branchPoints: CracklePoint[] = [{ x: bx, y: by }];
      const branchSteps = 2 + Math.floor(rand() * 3);
      for (let s = 0; s < branchSteps; s += 1) {
        const turn = (rand() - 0.5) * 0.4;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const nextX = bdx * cos - bdy * sin;
        const nextY = bdx * sin + bdy * cos;
        bdx = nextX;
        bdy = nextY;
        const stepLength = segment * (0.45 + rand() * 0.5);
        bx += bdx * stepLength;
        by += bdy * stepLength;
        branchPoints.push({ x: bx, y: by });
      }
      strokes.push({
        points: branchPoints,
        width: baseWidth * widthScale * (0.3 + rand() * 0.4),
        branch: true,
      });
    }
  }

  return strokes;
}

/**
 * 把裂纹画到 2D 上下文。
 *
 * 用二次贝塞尔穿过相邻点的中点做平滑，比直接 lineTo 少一堆硬角；
 * 线端与拐角一律 round，靛蓝渗进裂隙边缘本就是圆钝的。
 */
export function drawCrackleStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly CrackleStroke[],
  { color, alpha = 0.78 }: { color: string; alpha?: number },
): void {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;

  for (const stroke of strokes) {
    const points = stroke.points;
    if (points.length < 2) continue;
    ctx.lineWidth = stroke.width;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length - 1; i += 1) {
      const current = points[i];
      const next = points[i + 1];
      const midX = (current.x + next.x) / 2;
      const midY = (current.y + next.y) / 2;
      ctx.quadraticCurveTo(current.x, current.y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }

  ctx.restore();
}