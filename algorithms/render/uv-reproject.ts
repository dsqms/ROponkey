import * as THREE from "three";

/**
 * 扫描件 UV 重投影。
 *
 * 摄影测量扫出来的 GLB，原生 UV 是一张「图集」：成百上千个小面片各自
 * 被塞进 0–1 的方块里，每片朝向、缩放都不一样。把一张完整纹样按这种 UV
 * 铺上去，花纹会被切成上千块碎片，每块各转各的角度——这正是「贴图按模型
 * 不同朝向的小版块分别贴」的观感来源。
 *
 * 站内整条链路（涂鸦画布、AI 纹样、程序化纹样、卡片页）其实都假设 UV 是
 * 一次连续的柱面展开：v 随高度连续，u 绕一圈、只在背面接缝处跳变。
 * scripts/build-scanned.mjs 离线构建时就是这么做的，但这批资产并没有跑过它。
 *
 * 这里在运行时把 UV 重算一遍，不依赖资产重新上传：
 * - cyl    柱面：绕一圈的一次连续展开，只有一条接缝，且接缝放在右侧，
 *          正面与背面都是完整的连续纹样；
 * - planar 平面：地毯、挂布这类平铺实物，自上而下投影。
 *
 * 只有这两种模式，且都不做「按朝向分面」的盒式投影：
 * 分面会让正面与背面各取一段纹样，左右两片看起来像镜像过去的两块，
 * 正是「两侧对称」观感的来源。宁可在窄面（袖口、侧围）接受一点拉伸，
 * 也要保证整块布是从中缝起、连续绕过去的一段纹样。
 *
 * 柱面会有一条背面接缝：跨界三角形若直接插值，会被拉成一条横贯整块布的花纹。
 * 处理办法与构建脚本一致——把跨界三角形里 u<0.5 的顶点复制一份、u+1，
 * 接缝两侧在纹理上正好相差一个周期，采样连续，看不出接缝。
 */

export type UvProjectionMode = "cyl" | "planar";

const TAU = Math.PI * 2;

export interface ProjectBounds {
  minX: number;
  minY: number;
  minZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

/** 取几何包围盒为投影范围；尺寸为 0 的轴按 1 处理，避免除零 */
export function boundsOfBox(box: THREE.Box3): ProjectBounds {
  const size = new THREE.Vector3();
  box.getSize(size);
  return {
    minX: box.min.x,
    minY: box.min.y,
    minZ: box.min.z,
    sizeX: size.x || 1,
    sizeY: size.y || 1,
    sizeZ: size.z || 1,
  };
}

/**
 * 接缝（u=0/1）落在模型的哪个方位，用「正面中缝取到纹样的哪个 u」表示。
 *
 * 0.25 = 接缝落在右侧（当前采用）：正面中缝取纹样 0.25 处，正面与背面
 *        各自都是纹样里连续的一段，一条竖直接缝被挪到侧身；
 * 0.5  = 接缝落在正面正中（上一版）：最直观，但正面一条接缝太显眼；
 * 0.75 = 接缝落在左侧。
 * 只改这一个数就能挪接缝，不需要动公式。
 */
const U_VALUE_AT_FRONT = 0.25;

/**
 * 单个顶点的新 UV。纯函数，便于在 Node 里直接拿真实模型数据验证。
 * box 模式需要法线判断朝向；法线缺失时退回柱面。
 *
 * 三个模式都按「等比例」归一：u 转一圈、v 走同样的物理长度，
 * 这样一张正方形纹样铺上去不会被拉成长条（连衣裙衣长往往是周长的 0.6 倍）。
 */
export function projectVertexUv(
  mode: UvProjectionMode,
  x: number,
  y: number,
  z: number,
  nx: number,
  ny: number,
  nz: number,
  b: ProjectBounds,
): [number, number] {
  // 一圈的物理长度：取水平两个方向里较大的一个当直径
  const turn = Math.PI * Math.max(b.sizeX, b.sizeZ);

  if (mode === "planar") {
    // 平铺实物：一个纹样块 = 较大的那条水平边，横竖同尺度
    const span = Math.max(b.sizeX, b.sizeZ);
    return [(x - b.minX) / span, (z - b.minZ) / span];
  }

  // 柱面：atan2 给出方位角（+Z 正面 → 0.5 处），减掉 U_VALUE_AT_FRONT 决定
  // 接缝落在哪个方位（0.75 = 接缝移到右侧，正面看到的是纹样连续的一段）。
  // 纵向按「一圈的长度」归一，一张正方形纹样绕身铺开不会被拉长。
  let u = Math.atan2(z, x) / TAU + 0.25 - U_VALUE_AT_FRONT;
  u -= Math.floor(u);
  return [u, (y - b.minY) / turn];
}

/**
 * 把几何的 UV 换成连续投影，并拆开背面接缝。
 *
 * 注意 `matrix`：这批扫描件的 GLB 节点统一带一个 +90° 绕 X 的旋转
 * （几何本地是 Z 朝上、场景里才是 Y 朝上）。柱面投影必须站在「场景空间」里算，
 * 否则会把衣长当成进深、把进深当成衣长，纹样就会糊成竖条。
 *
 * 直接改传入几何会污染 useGLTF 的全局缓存，所以先 clone 再改；
 * 其余属性（法线、顶点色等）按同一套复制索引一起扩展，不会错位。
 */
export function reprojectGeometry(
  source: THREE.BufferGeometry,
  mode: UvProjectionMode = "cyl",
  matrix?: THREE.Matrix4,
  boundsOverride?: ProjectBounds,
): { geometry: THREE.BufferGeometry; duplicates: number; bounds: ProjectBounds } {
  const geo = source.clone();
  if (!geo.getAttribute("position")) {
    const fallbackBounds = boundsOverride ?? { minX: 0, minY: 0, minZ: 0, sizeX: 1, sizeY: 1, sizeZ: 1 };
    return { geometry: geo, duplicates: 0, bounds: fallbackBounds };
  }

  const pos = geo.getAttribute("position");
  const nrm = geo.getAttribute("normal");
  const count = pos.count;

  // 先在场景空间里求包围盒，再逐点投影
  const world = new THREE.Vector3();
  const worldNrm = new THREE.Vector3();
  const box = new THREE.Box3();
  const rotating = Boolean(matrix);
  for (let i = 0; i < count; i += 1) {
    world.set(pos.getX(i), pos.getY(i), pos.getZ(i));
    if (matrix) world.applyMatrix4(matrix);
    box.expandByPoint(world);
  }
  const bounds = boundsOverride ?? boundsOfBox(box);

  const uv = new Float32Array(count * 2);
  const normalMatrix = matrix ? new THREE.Matrix3().getNormalMatrix(matrix) : null;
  for (let i = 0; i < count; i += 1) {
    world.set(pos.getX(i), pos.getY(i), pos.getZ(i));
    if (matrix) world.applyMatrix4(matrix);
    let nx = 0;
    let ny = 0;
    let nz = 0;
    if (nrm) {
      worldNrm.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
      if (normalMatrix) worldNrm.applyMatrix3(normalMatrix);
      nx = worldNrm.x;
      ny = worldNrm.y;
      nz = worldNrm.z;
    }
    const [u, v] = projectVertexUv(mode, world.x, world.y, world.z, nx, ny, nz, bounds);
    uv[i * 2] = u;
    uv[i * 2 + 1] = v;
  }

  // 没有索引的几何先补一个顺序索引，接缝复制才有地方写回
  let index = geo.getIndex();
  if (!index) {
    const seq = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) seq[i] = i;
    geo.setIndex(new THREE.BufferAttribute(seq, 1));
    index = geo.getIndex();
  }
  const idx = index as THREE.BufferAttribute;
  const outIndex = new Uint32Array(idx.count);

  // 柱面接缝：跨 u=0/1 的三角形，把低 u 顶点复制成 u+1
  const canSplit = mode === "cyl";
  const dupMap = new Map<number, number>();
  const dupSources: number[] = [];
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t);
    const b0 = idx.getX(t + 1);
    const c = idx.getX(t + 2);
    const ua = uv[a * 2];
    const ub = uv[b0 * 2];
    const uc = uv[c * 2];
    const max = Math.max(ua, ub, uc);
    const min = Math.min(ua, ub, uc);
    if (canSplit && max - min > 0.5) {
      const mapped = [a, b0, c].map((v) => {
        if (uv[v * 2] >= 0.5) return v;
        let d = dupMap.get(v);
        if (d === undefined) {
          d = count + dupSources.length;
          dupMap.set(v, d);
          dupSources.push(v);
        }
        return d;
      });
      outIndex[t] = mapped[0];
      outIndex[t + 1] = mapped[1];
      outIndex[t + 2] = mapped[2];
    } else {
      outIndex[t] = a;
      outIndex[t + 1] = b0;
      outIndex[t + 2] = c;
    }
  }

  const dupCount = dupSources.length;
  const total = count + dupCount;

  // 顶点属性按相同顺序扩展，复制体沿用原顶点数据；UV 的复制体额外 +1
  if (dupCount > 0) {
    for (const name of Object.keys(geo.attributes)) {
      const attr = geo.getAttribute(name) as THREE.BufferAttribute;
      const size = attr.itemSize;
      const Ctor = (attr.array as Float32Array).constructor as {
        new (length: number): Float32Array;
      };
      const next = new Ctor(total * size) as unknown as Float32Array;
      next.set(attr.array as unknown as Float32Array, 0);
      for (let k = 0; k < dupCount; k += 1) {
        const src = dupSources[k];
        for (let c2 = 0; c2 < size; c2 += 1) {
          next[(count + k) * size + c2] = (attr.array as unknown as Float32Array)[src * size + c2];
        }
      }
      geo.setAttribute(name, new THREE.BufferAttribute(next, size, attr.normalized));
    }

    const nextUv = new Float32Array(total * 2);
    nextUv.set(uv, 0);
    for (let k = 0; k < dupCount; k += 1) {
      const src = dupSources[k];
      nextUv[(count + k) * 2] = uv[src * 2] + 1;
      nextUv[(count + k) * 2 + 1] = uv[src * 2 + 1];
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(nextUv, 2));
  } else {
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  }

  geo.setIndex(new THREE.BufferAttribute(outIndex, 1));
  geo.computeBoundingSphere();
  return { geometry: geo, duplicates: dupCount, bounds };
}

/**
 * 同一个几何 + 模式只算一次：渲染函数每次 render 都会调用，
 * 重投影 30 万顶点不能跟着 React 重渲染反复跑。
 */
const cache = new Map<string, THREE.BufferGeometry>();
const MAX_CACHE_SIZE = 16;

export function reprojectedGeometry(
  geometry: THREE.BufferGeometry,
  mode: UvProjectionMode = "cyl",
  matrix?: THREE.Matrix4,
  boundsOverride?: ProjectBounds,
): THREE.BufferGeometry {
  // 旋转量进 key：同一份几何若挂在不同朝向的节点下，投影结果并不相同
  // 用全部 16 个元素的原值：toFixed(4) 会让差异极小的矩阵撞 key，slice(0,15) 还会漏掉第 16 项
  const rotationKey = matrix ? Array.from(matrix.elements).join(",") : "identity";
  // 契约修订 #1：缓存 key 必须含 boundsOverride 的 6 个数值
  const boundsKey = boundsOverride
    ? `${boundsOverride.minX},${boundsOverride.minY},${boundsOverride.minZ},${boundsOverride.sizeX},${boundsOverride.sizeY},${boundsOverride.sizeZ}`
    : "auto";
  const key = `${geometry.uuid}:${mode}:${rotationKey}:${boundsKey}`;
  const hit = cache.get(key);
  if (hit) {
    // Map 保留插入顺序：命中后移到队尾，避免活跃几何被优先淘汰。
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const { geometry: next } = reprojectGeometry(geometry, mode, matrix, boundsOverride);
  cache.set(key, next);
  if (cache.size > MAX_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.get(oldestKey)?.dispose();
      cache.delete(oldestKey);
    }
  }
  return next;
}
