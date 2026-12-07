/**
 * UV 窗口映射：几何与 UV 窗口的纯逻辑计算。
 *
 * 本模块零依赖 React/DOM，只依赖 three 与类型，可由 Node 测试脚本直接 import。
 *
 * 核心职责：
 * 1. 从整衣包围盒计算有效 UV 窗口（u0,v0,uSpan,vSpan）；
 * 2. 剔除辅助网格（底片、影子、隐身碰撞盒）；
 * 3. 计算 allover / composed 两种模式的 repeat/offset/wrap；
 * 4. 同步 Texture.wrap/repeat/offset（wrap 变化时置 needsUpdate）。
 */

import * as THREE from "three";
import type { ProjectBounds, UvProjectionMode } from "./uv-reproject";
import type { CarrierId } from "@/lib/data/carriers";
import type { StyleShape } from "@/lib/data/styles";
import type { PlacementMode } from "@/lib/types/placement";

/**
 * 跨模块系统的 Mesh 判定。
 *
 * 本模块被 tsc 编译成 ESM（`import * as THREE from "three"`），而 Node 测试脚本用
 * CJS 的 `require("three")` 造网格：两边的 constructor 不是同一个对象，
 * `obj instanceof THREE.Mesh` 恒为 false，会把所有网格误判成非网格（实测断言 2/3/8 全挂）。
 * 因此沿用 three 自带的 `isMesh` 标记做 duck typing（与 three 内部判定同源），
 * 不依赖构造器身份；这里用带结构的类型谓词收窄，避免使用裸 any 断言。
 */
interface MeshLikeObject extends THREE.Object3D {
  isMesh?: boolean;
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material | THREE.Material[];
}

function isMeshObject(obj: THREE.Object3D): obj is THREE.Mesh {
  const candidate = obj as MeshLikeObject;
  return candidate.isMesh === true && candidate.geometry !== undefined;
}

export interface UvWindowMetrics {
  u0: number;
  v0: number;
  uSpan: number;
  vSpan: number;
  worldAspect: number;
  uvMode: UvProjectionMode;
  size: [number, number, number];
}

export interface TextureTransformSpec {
  repeat: [number, number];
  offset: [number, number];
  wrapS: THREE.Wrapping;
  wrapT: THREE.Wrapping;
}

/**
 * 暂定值，B3 用实测替换。
 * 程序化载体 vSpan 恒 1，不受此影响。
 */
export const CARRIER_WORLD_ASPECT: Readonly<Record<CarrierId, number>> = {
  scarf: 1.0,
  shawl: 1.0,
  bucketHat: 1.4,
  cap: 1.5,
  beret: 1.3,
  headband: 1.2,
  dress: 2.4,
  skirt: 2.2,
  shirt: 2.0,
  tee: 2.0,
  apron: 1.8,
  tote: 1.6,
  crossbody: 1.5,
  backpack: 1.7,
  cushion: 1.0,
};

/**
 * 把 Box3 转为 ProjectBounds，空盒 / 退化轴按 1 处理。
 * 与 uv-reproject.ts:boundsOfBox 一致。
 */
export function sanitizeBounds(box: THREE.Box3): ProjectBounds {
  if (box.isEmpty()) {
    return { minX: 0, minY: 0, minZ: 0, sizeX: 1, sizeY: 1, sizeZ: 1 };
  }
  const size = new THREE.Vector3();
  box.getSize(size);
  const isValid = (s: number) => Number.isFinite(s) && s > 1e-6;
  return {
    minX: box.min.x,
    minY: box.min.y,
    minZ: box.min.z,
    sizeX: isValid(size.x) ? size.x : 1,
    sizeY: isValid(size.y) ? size.y : 1,
    sizeZ: isValid(size.z) ? size.z : 1,
  };
}

/**
 * 从 ProjectBounds 计算 UV 窗口。
 *
 * - cyl: turn=π·max(sizeX,sizeZ)（直径不是半径），uSpan=1，vSpan=sizeY/turn；
 *   worldAspect 用椭圆周长近似公式（Ramanujan II）/ sizeY。
 * - planar: span=max(sizeX,sizeZ)，uSpan=sizeX/span，vSpan=sizeZ/span，
 *   worldAspect=sizeX/sizeZ，禁用 sizeY。
 */
export function computeUvWindowFromBounds(
  b: ProjectBounds,
  uvMode: UvProjectionMode,
  origin?: { u0?: number; v0?: number },
): UvWindowMetrics {
  const u0 = origin?.u0 ?? 0;
  const v0 = origin?.v0 ?? 0;

  if (uvMode === "planar") {
    const span = Math.max(b.sizeX, b.sizeZ);
    const uSpan = Math.max(1e-4, b.sizeX / span);
    const vSpan = Math.max(1e-4, b.sizeZ / span);
    const worldAspect = b.sizeX / b.sizeZ;
    return {
      u0,
      v0,
      uSpan,
      vSpan,
      worldAspect,
      uvMode: "planar",
      size: [b.sizeX, b.sizeY, b.sizeZ],
    };
  }

  // cyl: 直径 = max(sizeX,sizeZ)
  const major = Math.max(b.sizeX, b.sizeZ);
  const minor = Math.min(b.sizeX, b.sizeZ);
  const turn = Math.PI * major;
  const uSpan = 1;
  const vSpan = Math.max(1e-4, b.sizeY / turn);

  // 椭圆周长近似（Ramanujan II）
  const a = 0.36 * major;
  const b2 = 0.5 * minor;
  const C = Math.PI * (3 * (a + b2) - Math.sqrt((3 * a + b2) * (a + 3 * b2)));
  const worldAspect = C / b.sizeY;

  return {
    u0,
    v0,
    uSpan,
    vSpan,
    worldAspect,
    uvMode: "cyl",
    size: [b.sizeX, b.sizeY, b.sizeZ],
  };
}

/**
 * 收集布料网格，剔除辅助网格（底片、影子、碰撞盒）。
 *
 * 三层剔除：
 * 1. 硬隐藏：祖先链 visible===false。
 * 2. 软剔除：祖先/几何名命中 shadow|plane|ground... / 材质 visible===false
 *    或 transparent&&opacity<=0.15 / 底片启发式（候选≥2 且非 planar 时，
 *    高度<0.025·H_all、纵向中心在总盒底部8%、水平跨度>1.35×其余）。
 * 3. 双兜底：剔除后空集→全量恢复；被剔网格顶点占可见顶点≥40% 且（cyl）
 *    高度≥0.35·H_all→救回。
 */
export function collectFabricMeshes(
  root: THREE.Object3D,
  uvMode: UvProjectionMode,
  rootMatrix?: THREE.Matrix4,
): {
  keptMeshes: THREE.Mesh[];
  keptSet: ReadonlySet<THREE.Mesh>;
  garmentBox: THREE.Box3;
  projectBounds: ProjectBounds;
  uvWindow: UvWindowMetrics;
} {
  const allMeshes: THREE.Mesh[] = [];
  const candidates: THREE.Mesh[] = [];
  const totalBox = new THREE.Box3();

  // 第一遍：收集所有非硬隐藏的 Mesh，求总包围盒
  root.traverse((obj) => {
    if (!isMeshObject(obj)) return;
    const mesh = obj;
    // 硬隐藏：祖先链任一 visible===false
    let parent: THREE.Object3D | null = obj;
    let hidden = false;
    while (parent) {
      if (parent.visible === false) {
        hidden = true;
        break;
      }
      parent = parent.parent;
    }
    if (hidden) return;

    allMeshes.push(mesh);
    const posAttr = mesh.geometry?.getAttribute?.("position");
    if (!posAttr) return;

    const world = new THREE.Vector3();
    const pos = mesh.geometry.getAttribute("position");
    const mat = rootMatrix ? new THREE.Matrix4().multiplyMatrices(rootMatrix, mesh.matrixWorld) : mesh.matrixWorld;
    for (let i = 0; i < pos.count; i += 1) {
      world.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      world.applyMatrix4(mat);
      totalBox.expandByPoint(world);
    }
    candidates.push(mesh);
  });

  if (candidates.length === 0) {
    // 空集兜底：全部保留
    const fallbackBounds = sanitizeBounds(totalBox);
    const fallbackWindow = computeUvWindowFromBounds(fallbackBounds, uvMode);
    return {
      keptMeshes: allMeshes,
      keptSet: new Set(allMeshes),
      garmentBox: totalBox,
      projectBounds: fallbackBounds,
      uvWindow: fallbackWindow,
    };
  }

  const H_all = totalBox.max.y - totalBox.min.y;
  const X_span = totalBox.max.x - totalBox.min.x;
  const Z_span = totalBox.max.z - totalBox.min.z;

  // 软剔除正则
  const badNameRe = /shadow|plane|ground|floor|stage|backdrop|turntable|pedestal|collider|helper/i;
  const badMatRe = /shadow|ground|floor|invisible|occluder/i;

  interface MeshMeta {
    mesh: THREE.Mesh;
    height: number;
    centerY: number;
    xSpan: number;
    zSpan: number;
    vertexCount: number;
    softRejected: boolean;
  }

  const metas: MeshMeta[] = candidates.map((mesh) => {
    const box = new THREE.Box3();
    const pos = mesh.geometry.getAttribute("position");
    const world = new THREE.Vector3();
    const mat = rootMatrix ? new THREE.Matrix4().multiplyMatrices(rootMatrix, mesh.matrixWorld) : mesh.matrixWorld;
    for (let i = 0; i < pos.count; i += 1) {
      world.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      world.applyMatrix4(mat);
      box.expandByPoint(world);
    }
    const h = box.max.y - box.min.y;
    const cy = (box.max.y + box.min.y) / 2;
    const xs = box.max.x - box.min.x;
    const zs = box.max.z - box.min.z;

    // 名称剔除
    let rejected = false;
    let obj: THREE.Object3D | null = mesh;
    while (obj) {
      if (obj.name && badNameRe.test(obj.name)) {
        rejected = true;
        break;
      }
      if (isMeshObject(obj) && obj.geometry.name && badNameRe.test(obj.geometry.name)) {
        rejected = true;
        break;
      }
      obj = obj.parent;
    }

    // 材质剔除
    const mat2 = mesh.material;
    if (mat2) {
      const mats = Array.isArray(mat2) ? mat2 : [mat2];
      for (const m of mats) {
        if (m.visible === false) rejected = true;
        if (isShadowMaterialLike(m) && m.isShadowMaterial) rejected = true;
        if (m.name && badMatRe.test(m.name)) rejected = true;
        if (m.transparent && m.opacity <= 0.15) rejected = true;
      }
    }

    return { mesh, height: h, centerY: cy, xSpan: xs, zSpan: zs, vertexCount: pos.count, softRejected: rejected };
  });

  // 底片启发式：候选≥2 且非 planar
  if (metas.length >= 2 && uvMode !== "planar") {
    const kept = metas.filter((m) => !m.softRejected);
    if (kept.length > 0) {
      const otherXs = kept.map((m) => m.xSpan).sort((a, b) => a - b);
      const otherZs = kept.map((m) => m.zSpan).sort((a, b) => a - b);
      const medianX = otherXs[Math.floor(otherXs.length / 2)];
      const medianZ = otherZs[Math.floor(otherZs.length / 2)];

      for (const m of metas) {
        if (m.softRejected) continue;
        const isThin = m.height < 0.025 * H_all;
        const isLow = m.centerY - totalBox.min.y < 0.08 * H_all;
        const isWide = m.xSpan > 1.35 * medianX || m.zSpan > 1.35 * medianZ;
        if (isThin && isLow && isWide) {
          m.softRejected = true;
        }
      }
    }
  }

  let keptMetas = metas.filter((m) => !m.softRejected);

  // 兜底 1：剔除后空集→全量恢复
  if (keptMetas.length === 0) {
    keptMetas = metas;
  }

  // 兜底 2：≥40% 顶点 且（cyl）高度≥0.35·H_all→救回
  const keptVerts = keptMetas.reduce((s, m) => s + m.vertexCount, 0);
  const rejectedMetas = metas.filter((m) => m.softRejected);
  const keptSet2 = new Set(keptMetas);
  for (const m of rejectedMetas) {
    if (keptSet2.has(m)) continue; // 兜底 1 已经包含
    const ratio = m.vertexCount / (keptVerts + m.vertexCount);
    const isTall = uvMode === "cyl" && m.height >= 0.35 * H_all;
    if (ratio >= 0.4 && (uvMode === "planar" || isTall)) {
      keptMetas.push(m);
    }
  }

  const keptMeshes = keptMetas.map((m) => m.mesh);
  const keptSet = new Set(keptMeshes);

  // 对保留网格重新求盒
  const garmentBox = new THREE.Box3();
  for (const m of keptMetas) {
    const pos = m.mesh.geometry.getAttribute("position");
    const world = new THREE.Vector3();
    const mat = rootMatrix ? new THREE.Matrix4().multiplyMatrices(rootMatrix, m.mesh.matrixWorld) : m.mesh.matrixWorld;
    for (let i = 0; i < pos.count; i += 1) {
      world.set(pos.getX(i), pos.getY(i), pos.getZ(i));
      world.applyMatrix4(mat);
      garmentBox.expandByPoint(world);
    }
  }

  const projectBounds = sanitizeBounds(garmentBox);
  const uvWindow = computeUvWindowFromBounds(projectBounds, uvMode);

  return { keptMeshes, keptSet, garmentBox, projectBounds, uvWindow };
}

/**
 * 解析 UV 窗口：从 ModelBounds（实测）或 CARRIER_WORLD_ASPECT（暂定）推导。
 * 程序化载体无实测，vSpan 恒 1。
 */
export function resolveUvWindow(
  carrier: CarrierId,
  style?: StyleShape,
  modelBounds?: { u0?: number; v0?: number; uSpan?: number; vSpan?: number; worldAspect?: number; size?: [number, number, number] },
): UvWindowMetrics {
  const uvMode = style?.glb?.uv ?? "cyl";
  const u0 = modelBounds?.u0 ?? 0;
  const v0 = modelBounds?.v0 ?? 0;
  const uSpan = modelBounds?.uSpan ?? 1;
  const vSpan = modelBounds?.vSpan ?? 1;
  const worldAspect = modelBounds?.worldAspect ?? CARRIER_WORLD_ASPECT[carrier];
  const size = modelBounds?.size ?? [1, 1, 1];

  return { u0, v0, uSpan, vSpan, worldAspect, uvMode, size };
}

/** 类型谓词：检查材质是否为阴影材质（THREE 未导出此类型） */
function isShadowMaterialLike(m: THREE.Material): m is THREE.Material & { isShadowMaterial?: boolean } {
  return "isShadowMaterial" in m;
}

/**
 * 计算贴图变换：allover 与 composed 双轨。
 *
 * - allover: 保持现状逻辑（repeat 受 density 控制），wrapS/wrapT 均 Repeat。
 * - composed: repeat=[1/uSpan,1/vSpan], offset=[-u0/uSpan,-v0/vSpan]；
 *   cyl 时 wrapS=Repeat（保接缝环绕），wrapT=ClampToEdge；
 *   planar 时双 Clamp。
 * - 涂鸦层（PaintFabricMaterial）：恒 Repeat/Repeat、paintRepeat、offset=[0,0]。
 */
export function resolveTextureTransform(opts: {
  placementMode: PlacementMode;
  carrier: CarrierId;
  style?: StyleShape;
  embroidered: boolean;
  hasPatternImage: boolean;
  textureDensity: number;
  carrierRepeat: [number, number];
  scannedCarrier: boolean;
  uvWindow: UvWindowMetrics;
}): { fabric: TextureTransformSpec; paintRepeat: [number, number] } {
  const { placementMode, carrier, embroidered, hasPatternImage, textureDensity, carrierRepeat, scannedCarrier, uvWindow } =
    opts;

  // 刺绣保护：无 patternImage 强制按 allover
  const forceAllover = embroidered && !hasPatternImage;

  if (placementMode === "allover" || forceAllover) {
    // allover 模式：与现状一致
    let repeat: [number, number];
    const scannedStyle = opts.style?.glb !== undefined;

    if (embroidered && !hasPatternImage) {
      // 刺绣一律 [1, 1]（与 viewer.tsx:703 一致）
      repeat = [1, 1];
    } else if (scannedCarrier || scannedStyle) {
      // 扫描载体或扫描款（非刺绣）→0.8+1.2×density
      const r = 0.8 + 1.2 * textureDensity;
      repeat = [r, r];
    } else {
      // 程序化→carrierRepeat×density
      repeat = [carrierRepeat[0] * textureDensity, carrierRepeat[1] * textureDensity];
    }

    // 程序化筒身刺绣：offset=[0.25,0]；其余[0,0]
    const isProgrammaticCyl = !scannedCarrier && !scannedStyle && uvWindow.uvMode === "cyl";
    const offset: [number, number] = forceAllover && isProgrammaticCyl ? [0.25, 0] : [0, 0];

    return {
      fabric: {
        repeat,
        offset,
        wrapS: THREE.RepeatWrapping,
        wrapT: THREE.RepeatWrapping,
      },
      // 涂鸦层同样 1:1，不跟纹样平铺走（理由见下方 composed 分支的注释）
      paintRepeat: [1, 1],
    };
  }

  // composed 模式
  const { u0, v0, uSpan, vSpan } = uvWindow;
  const repeat: [number, number] = [1 / uSpan, 1 / vSpan];
  const offset: [number, number] = [-u0 / uSpan, -v0 / vSpan];
  const wrapS = uvWindow.uvMode === "planar" ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  const wrapT = THREE.ClampToEdgeWrapping;

  // 涂鸦层的贴图永远 1:1 铺在衣料上，绝不跟纹样的「密度平铺」走。
  // 之前这里沿用了 allover 的 repeat（程序化载体 × 密度可到 6×6），
  // 结果在布上画一笔会出现 6×6 个同步笔迹——用户反馈的「多区块同步绘画」。
  const paintRepeat: [number, number] = [1, 1];

  return {
    fabric: { repeat, offset, wrapS, wrapT },
    paintRepeat,
  };
}

/**
 * 同步 Texture.wrap/repeat/offset。
 * 仅当 wrapS/wrapT 变化时置 needsUpdate=true（three 只在 version 递增时重设 wrap）。
 */
export function syncTextureUvTransform(tex: THREE.Texture, spec: TextureTransformSpec): void {
  const wrapChanged = tex.wrapS !== spec.wrapS || tex.wrapT !== spec.wrapT;
  tex.wrapS = spec.wrapS;
  tex.wrapT = spec.wrapT;
  tex.repeat.set(spec.repeat[0], spec.repeat[1]);
  tex.offset.set(spec.offset[0], spec.offset[1]);
  if (wrapChanged) {
    tex.needsUpdate = true;
  }
}

/** 供 ModelBounds 使用的类型别名 */
export type { UvProjectionMode };
