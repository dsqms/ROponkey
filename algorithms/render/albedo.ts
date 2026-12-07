import os from "os";
import path from "path";
import sharp from "sharp";

/**
 * 生成图 → 可用的 3D 贴图（Albedo）后处理。
 *
 * 为什么要这一步：提示词能定住「像不像一块扎染布」，却定不住两件事——
 *   1. 色相。同一段提示词，模型会在深靛、鲜青、紫蓝之间漂移。用户的要求是
 *      「只有不同深浅的蓝白」，这件事只能由代码保证，不能指望采样。
 *   2. 边缘。画面四边切开的那半枚纹样，贴到模型上就是「四分之一的放射纹」。
 *      提示词写满「每一枚都要完整」也压不住——模型天生把画面当成一块布的局部。
 *
 * 所以这里做两步纯图像运算，不改形态、不重绘：
 *   toneToIndigo()  按亮度把整幅重映射到连续的靛蓝 → 月白色带；
 *   trimBox()       裁掉生成图自带的展板灰边。
 *
 * 滚半幅+镜面混合的「无缝拼回」实测弊大于利：中心那行/列未参与混合会留下
 * 一条贯穿细线，结构化纹样（螺旋、圆点、花朵）还会被镜像复制成双胞胎。
 * 用户口径是「纹样完整、画面平整」，所以默认关闭；仅在显式设置
 * PATTERN_SEAMLESS=1 时才启用（函数内已修掉细线 bug）。
 */

const SIZE = 1024;

const WHITE: RGB = [246, 241, 230]; // 坯布月白
const MID: RGB = [42, 85, 120]; // 中靛
const DEEP: RGB = [23, 46, 68]; // 深靛

type RGB = [number, number, number];

export interface AlbedoResult {
  buffer: Buffer;
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/**
 * 亮度 → 靛蓝渐变（连续，不再切三段）。
 *
 * 旧版把亮度硬切成三档（0–0.38 深靛、0.38–0.72 中靛、0.72 以上月白），
 * 每档内部的所有明暗层次都被压成同一个色值：布面像三色丝网印，深浅过渡
 * 全丢。现在改成连续映射——0 深靛、0.5 中靛、1 月白，中间线性插值。
 * 仍然只有蓝白两系（满足「只有深浅蓝白」），但保留万相原图的层次。
 */
function indigoTone(l: number): RGB {
  const t = Math.min(1, Math.max(0, l));
  return t < 0.5 ? mix(DEEP, MID, t * 2) : mix(MID, WHITE, (t - 0.5) * 2);
}

/** 直方图分位：用来把亮度拉伸到 0–1，避免原图整体偏灰或过曝 */
function percentiles(gray: Float32Array): [number, number] {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) {
    hist[Math.min(255, Math.max(0, Math.round(gray[i] * 255)))]++;
  }
  const total = gray.length;
  const pick = (q: number) => {
    const target = total * q;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v / 255;
    }
    return 1;
  };
  return [pick(0.02), pick(0.98)];
}

/**
 * 把归一化后的图变成可平铺（tileable）纹理。【默认关闭，见文件头】
 *
 * 生成图的四边各切着半枚纹样，直接平贴会在边界上露出「四分之一放射纹」。
 * 提示词压不住这件事——模型天生把画面当成一块布的局部，不会为平铺留白。
 * 图像层面有两条经典路线：
 *
 *   A. 找重复周期、裁出整数个周期再缩放：实测不可靠。扎染纹样随机错落，
 *      没有严格周期，自相关在半幅处也会出高分峰，裁完画面里凭空多出两条
 *      浅色竖带；把触发条件收紧后又几乎永不触发，等于没做。已废弃。
 *   B. 滚半幅 + 镜面混合（本条路线）：
 *      1. 两个方向各滚半幅。滚动不破坏环绕连续性——滚完后图的左边缘取自
 *         原图正中、右边缘取自正中偏左一列，两者本来是相邻列，天然衔接；
 *         原来的四边接缝则被挪到了画面正中，合成一道十字缝。
 *      2. 以镜面混合修掉十字缝：缝两侧 ±SEAM_BAND 内的像素，按余弦权重在
 *         原值与镜像位置的值之间插值，成对写回（见下方循环注释）。插值后
 *         缝两侧严格相等，十字缝消失。
 *
 * 代价是画面正中会留下一条宽约 2·SEAM_BAND 的轻微镜像对称带。扎染纹样
 * 有机无序，这条混合带远比「边缘半枚纹样」和「周期硬裁的暗缝」不显眼。
 */
// 混合带半宽（1024 幅面下约占 6%）。取 32 是实测折中：48 的镜像回声带在
// 大图样（扇形/花朵）上太显眼，24 以下过渡偏硬。可用环境变量微调。
const SEAM_BAND = Number(process.env.SEAM_BAND) || 32; // 混合带半宽（1024 幅面下约占 9%）

function makeSeamless(data: Buffer, w: number, h: number): Buffer {
  const ch = 3;
  // 1. 两个方向各滚半幅：原图四边接缝移到画面正中，四边换成原图内部的列/行
  const rolled = Buffer.alloc(w * h * ch);
  for (let y = 0; y < h; y++) {
    const sy = ((y + h / 2) % h) * w;
    for (let x = 0; x < w; x++) {
      const so = (sy + ((x + w / 2) % w)) * ch;
      const o = (y * w + x) * ch;
      rolled[o] = data[so];
      rolled[o + 1] = data[so + 1];
      rolled[o + 2] = data[so + 2];
    }
  }

  // 2. 滚后图的四边取自原图内部、天然连续，只剩正中的十字缝要修
  const out = Buffer.from(rolled);
  const healAxis = (axis: "x" | "y") => {
    const span = axis === "x" ? w : h;
    const center = span / 2;
    // 只处理混合带的一侧，再成对写回镜像位：out(p) === out(mirror(p)) 严格
    // 成立。若两侧各自插值，第二次混合会读到已被第一次改写过的值，权重叠加
    // 变形，缝两侧不再相等（实测会在带中央露出细缝）。
    for (let p = Math.max(1, center - SEAM_BAND + 1); p < center; p++) {
      const mp = span - p;
      const weight =
        0.25 * (1 + Math.cos((Math.PI * (center - p)) / SEAM_BAND));
      for (let t = 0; t < (axis === "x" ? h : w); t++) {
        const o = axis === "x" ? (t * w + p) * ch : (p * w + t) * ch;
        const mo = axis === "x" ? (t * w + mp) * ch : (mp * w + t) * ch;
        for (let c = 0; c < ch; c++) {
          const v = Math.round(
            out[o + c] + (out[mo + c] - out[o + c]) * weight,
          );
          out[o + c] = v;
          out[mo + c] = v;
        }
      }
    }
  };
  // 先水平后垂直；垂直混合读的是水平混合的结果，对称列的等量关系不会被破坏
  healAxis("x");
  healAxis("y");

  // 中心行/列自身没有镜像对象，未参与上面的成对插值。若保留原值，会和两侧
  // 已平均的像素差 1 像素，在画面正中留下贯穿整幅的细线（实测非常显眼）。
  for (let c = 0; c < ch; c++) {
    for (let t = 0; t < (w > h ? w : h); t++) {
      // 水平缝：逐行取中心列左右两邻的均值
      if (t < h) {
        const l = (t * w + w / 2 - 1) * ch + c;
        const r = (t * w + w / 2 + 1) * ch + c;
        out[(t * w + w / 2) * ch + c] = Math.round((out[l] + out[r]) / 2);
      }
      // 垂直缝：逐列取中心行上下两邻的均值
      if (t < w) {
        const u = ((h / 2 - 1) * w + t) * ch + c;
        const d = ((h / 2 + 1) * w + t) * ch + c;
        out[((h / 2) * w + t) * ch + c] = Math.round((out[u] + out[d]) / 2);
      }
    }
  }
  return out;
}

export async function toIndigoAlbedo(input: Buffer): Promise<AlbedoResult> {
  // 1. 统一成 1024 见方、三通道，并去掉模型自带的边带
  const base = sharp(input).resize(SIZE, SIZE, { fit: "cover" }).removeAlpha();

  const first = await base.clone().raw().toBuffer({ resolveWithObject: true });
  const box = trimBox(
    first.data,
    first.info.width,
    first.info.height,
    first.info.channels,
  );
  const trimmed =
    box.width === first.info.width && box.height === first.info.height
      ? base.clone()
      : base.clone().extract(box).resize(SIZE, SIZE, { fit: "fill" });

  const { data, info } = await trimmed
    .clone()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const channels = info.channels;

  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * channels;
    gray[i] =
      (0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]) / 255;
  }

  // 2. 色彩归一：亮度拉伸后映射到靛蓝色带
  const [lo, hi] = percentiles(gray);
  const span = Math.max(hi - lo, 0.05);

  const toned = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const l = (gray[i] - lo) / span;
    const tone = indigoTone(l);
    const o = i * 3;
    toned[o] = tone[0];
    toned[o + 1] = tone[1];
    toned[o + 2] = tone[2];
  }

  // 3. 默认不做无缝拼回：实测中心细线 + 镜像双胞胎比边缘残图更显眼。
  //    只有显式设置 PATTERN_SEAMLESS=1 时才启用（保留给需要严格平铺的场景）。
  const seamless =
    process.env.PATTERN_SEAMLESS === "1" ? makeSeamless(toned, w, h) : toned;

  const buffer = await sharp(seamless, {
    raw: { width: w, height: h, channels: 3 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  return { buffer };
}

/**
 * 裁掉生成图自带的边带。
 *
 * 模型经常给一条「展板式」的留白或浅灰底（实测夹缬出了上下两道灰边），
 * 那条边一旦归一化就是一圈浅灰带，贴到模型上非常突兀。
 *
 * 做法：用四条边的中位色当背景色，找出与背景差异明显的像素范围；
 * 只在裁掉面积 2%–40% 时才动手——太小的框说明是误判，太大的框说明
 * 画面本来就是满幅（鱼子缬这类），不该裁。
 */
function trimBox(
  data: Buffer | Uint8Array,
  w: number,
  h: number,
  ch: number,
): { left: number; top: number; width: number; height: number } {
  const full = { left: 0, top: 0, width: w, height: h };
  const samples: number[][] = [];
  for (let x = 0; x < w; x += 4) {
    for (const y of [0, h - 1]) {
      const o = (y * w + x) * ch;
      samples.push([data[o], data[o + 1], data[o + 2]]);
    }
  }
  for (let y = 0; y < h; y += 4) {
    for (const x of [0, w - 1]) {
      const o = (y * w + x) * ch;
      samples.push([data[o], data[o + 1], data[o + 2]]);
    }
  }
  const median = (i: number) => {
    const a = samples.map((s) => s[i]).sort((p, q) => p - q);
    return a[a.length >> 1] ?? 0;
  };
  const bg = [median(0), median(1), median(2)];

  // 四边若是「未染坯布」（暖白：R 明显高于 B），那是 WHOLE_MOTIF 特意要求的
  // 完整留边，裁掉后纹样又会被切在画面边缘——绝不能动。
  // 只有中性灰、亮度中等的展板底（模型给夹缬加的实物照灰边）才裁。
  const neutralBoard =
    bg[0] >= 120 && bg[0] < 245 && bg[0] - bg[2] <= 8 && bg[1] - bg[2] <= 8;
  if (!neutralBoard) return full;

  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * ch;
      const d = Math.max(
        Math.abs(data[o] - bg[0]),
        Math.abs(data[o + 1] - bg[1]),
        Math.abs(data[o + 2] - bg[2]),
      );
      if (d > 45) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0 || minX >= maxX || minY >= maxY) return full;

  const pad = Math.round(Math.min(w, h) * 0.008);
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const width = Math.min(w - left, maxX - minX + 1 + pad * 2);
  const height = Math.min(h - top, maxY - minY + 1 + pad * 2);

  const ratio = (width * height) / (w * h);
  return ratio >= 0.6 && ratio <= 0.98 ? { left, top, width, height } : full;
}

/** 后处理图的落盘目录：与展示卡纹样同一套「可写目录回退」策略 */
export function albedoDirs(): string[] {
  const dirs: string[] = [];
  const custom = process.env.ALBEDO_CACHE_DIR?.trim();
  if (custom) dirs.push(custom);
  dirs.push(path.join(process.cwd(), ".cache", "pattern-albedo"));
  dirs.push(path.join(os.tmpdir(), "yunran-pattern-albedo"));
  return [...new Set(dirs)];
}
