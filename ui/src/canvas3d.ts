// 3D 画布：只渲染视图模型里 located=true 的实体（§3.1 entities 是渲染唯一数据源）
// 视觉规则（spec §4 M2.5 显示改进）：
//   不透明 MeshStandardMaterial 按 kind 配色（KIND_COLOR）；环境光+半球光+castShadow 平行光，
//   渲染侧 PCFSoft 柔光阴影；板边 EdgesGeometry 细线（封边绿柔和/无封边灰）；
//   纹向箭头默认关（opts.showGrain），方向用 entity.faceAxes 三根带符号轴
//   （grain=length 沿 l̂、grain=width 沿 ŵ，grain=free 不画；spec §2.2）。
import * as THREE from 'three';
import { boardGeometry } from './panelgeo';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { CabinetView } from './api';
import type { ContextMenuRequest } from './context-menu';
import type { HoleView } from '../../core/view';
import type { PanelKind as EntityKind } from '../../core/module';
import { createPreviewMaterial } from './material-preview';

export type { EntityKind };

// 按 kind 不透明配色（spec §4；测试与实现同源）
export const KIND_COLOR: Record<EntityKind, number> = {
  side: 0xf2ede3,     // 柜体板柔白
  door: 0xe7dcc8,     // 门板微色差
  back: 0xd8d8ce,     // 背板浅灰
  shelf: 0xeee8db,    // 层板
  toekick: 0xe4dfd2,  // 脚条
  deco: 0xefe9dd,     // 其余定位板/未定位板
};

export const EDGE_GREEN = 0x2f9e4f;  // 有封边（柔和绿调，替旧 0x22aa44）
export const EDGE_GRAY = 0x9aa0a6;   // 无封边（替旧 0x888888）

export interface SceneOptions { showGrain?: boolean; hideDoors?: boolean; holeInspection?: boolean }  // 默认全 false

export const HOLE_KIND_COLOR: Record<HoleView['kind'], number> = {
  HoleV: 0x1976d2, SlotL: 0x8e44ad, HoleH: 0xe67e22,
};

type Vec3 = [number, number, number];

let arrowTexture: THREE.CanvasTexture | null = null;

// 本地 canvas 生成箭头纹理（纹向沿纹理 +X；零外部资源）
function grainArrowTexture(): THREE.Texture {
  if (arrowTexture) return arrowTexture;
  const c = document.createElement('canvas');
  c.width = 128; c.height = 32;
  const g = c.getContext('2d');
  if (!g) {
    // 无 2d 上下文的环境（如 jsdom）退化为空 DataTexture，箭头几何位置不变
    const data = new Uint8Array(4);
    arrowTexture = new THREE.DataTexture(data, 1, 1) as unknown as THREE.CanvasTexture;
    return arrowTexture;
  }
  g.clearRect(0, 0, 128, 32);
  g.strokeStyle = '#333333'; g.fillStyle = '#333333';
  g.lineWidth = 5; g.lineCap = 'round';
  g.beginPath(); g.moveTo(10, 16); g.lineTo(104, 16); g.stroke();
  g.beginPath(); g.moveTo(96, 6); g.lineTo(122, 16); g.lineTo(96, 26); g.closePath(); g.fill();
  arrowTexture = new THREE.CanvasTexture(c);
  return arrowTexture;
}

// faceAxes 三根带符号单位轴（世界轴对齐）→ 板件沿各轴的实际长度（size3d 分量加绝对值投影）
function axisLength(size3d: Vec3, axis: Vec3): number {
  return size3d[0]! * Math.abs(axis[0]) + size3d[1]! * Math.abs(axis[1]) + size3d[2]! * Math.abs(axis[2]);
}

function buildCabinet(scene: THREE.Scene, cab: CabinetView, opts: SceneOptions) {
  const panelById = new Map(cab.panels.map(p => [p.panelId, p]));
  // M4-A：entityId 与 boardId 同值（layout/connections 保证），据此取真形轮廓
  const boardByEntity = new Map((cab.boards2D ?? []).map(b => [b.boardId, b]));

  for (const ent of cab.entities) {
    if (!ent.located) continue; // 未定位实体不进 3D 场景（§5.3）
    const size3d = ent.size3d as Vec3;
    const [dx, dy, dz] = size3d;
    const center = new THREE.Vector3(...(ent.center as Vec3));
    const panel = panelById.get(ent.panelId);
    const kind: EntityKind = ent.kind ?? 'deco';

    // M4-A：有 2D 轮廓时按真实轮廓挤出（缺口/内框真挖空），否则退回盒子。
    // 几何都在板局部系（原点=板中心，u 沿宽、v 沿长、z 沿厚 ±T/2），朝向由 faceAxes 基矩阵给出——
    // 原实现直接摆世界轴对齐盒子，实际从未用上 faceAxes（spec §12 的 M4 债）。
    const board = boardByEntity.get(ent.entityId);
    const built = board
      ? boardGeometry({ L: board.L, W: board.W, T: board.T, outline: board.outline,
          ...(board.nativeTransform ? { nativeTransform: board.nativeTransform } : {}) })
      : { geometry: new THREE.BoxGeometry(dx, dy, dz), trueShape: false as const };
    const geometry = built.geometry;
    const axes = ent.faceAxes;
    const basis = axes
      ? new THREE.Matrix4().makeBasis(
          new THREE.Vector3(...(axes.w as Vec3)),   // 局部 X = ŵ（宽）
          new THREE.Vector3(...(axes.l as Vec3)),   // 局部 Y = l̂（长）
          new THREE.Vector3(...(axes.t as Vec3)))   // 局部 Z = t̂（厚）
      : new THREE.Matrix4();
    // 带符号轴基可能是左手系（镜像面）：此时矩阵行列式为负，法线会翻，用双面材质兜住
    const mirrored = basis.determinant() < 0;
    const mesh = new THREE.Mesh(geometry, createPreviewMaterial(kind, {
      color: KIND_COLOR[kind], transparent: Boolean(opts.holeInspection), opacity: opts.holeInspection ? 0.18 : 1,
      depthWrite: !opts.holeInspection, side: opts.holeInspection || mirrored ? THREE.DoubleSide : THREE.FrontSide,
    }));
    mesh.matrixAutoUpdate = false;
    basis.setPosition(center);
    mesh.matrix.copy(basis);
    mesh.position.copy(center);   // 与 matrix 同位；matrixAutoUpdate=false，仅作可读锚点/测试断言
    mesh.matrixWorldNeedsUpdate = true;
    mesh.name = ent.entityId;
    mesh.castShadow = !opts.holeInspection;
    mesh.receiveShadow = true;
    mesh.userData.kind = kind;
    mesh.userData.entityId = ent.entityId;   // 点选/高亮锚点（spec §5 板件表联动）
    mesh.userData.trueShape = built.trueShape;
    scene.add(mesh);

    // 封边描边：整板线框色（有任一边封边>0 则绿，否则灰）。
    // 挂为板件 mesh 子节点（同纹向箭头模式）：隐门置 mesh visible=false 时边线随父级一起隐藏
    const edges = panel?.edges;
    const hasEdge = edges ? Object.values(edges).some(v => v > 0) : false;
    const line = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry, 15),
      new THREE.LineBasicMaterial({ color: hasEdge ? EDGE_GREEN : EDGE_GRAY,
        transparent: Boolean(opts.holeInspection), opacity: opts.holeInspection ? 0.45 : 1 }));
    mesh.add(line);

    // 纹向箭头：默认关（opts.showGrain 开）。方向/位置用 faceAxes 三根带符号轴
    // （l̂=长度方向，ŵ=宽度方向，+t̂=正厚面）；grain=length 沿 l̂、grain=width 沿 ŵ，grain=free 不画
    // 挂为板件子节点，scene 顶层仍是一板一 mesh
    if (opts.showGrain && ent.faceAxes &&
        (panel?.grain === 'length' || panel?.grain === 'width')) {
      const gKey: 'l' | 'w' = panel.grain === 'length' ? 'l' : 'w';  // grain 名 → faceAxes 键
      const gAxis = ent.faceAxes[gKey] as Vec3;          // l̂ 或 ŵ
      const across = ent.faceAxes[gKey === 'l' ? 'w' : 'l'] as Vec3;
      const dir = new THREE.Vector3(...gAxis);
      const t = new THREE.Vector3(...(ent.faceAxes.t as Vec3));
      const span = axisLength(size3d, gAxis);
      const acrossLen = axisLength(size3d, across);
      const plane = new THREE.PlaneGeometry(span * 0.8, Math.min(acrossLen, span) * 0.3);
      const arrow = new THREE.Mesh(plane, new THREE.MeshBasicMaterial({
        map: grainArrowTexture(), transparent: true, side: THREE.DoubleSide, depthWrite: false,
      }));
      const yAxis = new THREE.Vector3().crossVectors(t, dir); // l̂×ŵ=t̂ 右手基 → t×dir = 另一横向
      arrow.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(dir, yAxis, t));
      arrow.position.copy(t.clone().multiplyScalar(axisLength(size3d, ent.faceAxes.t as Vec3) / 2 + 0.5));
      mesh.add(arrow);
    }
  }
}

/** Draws each declared drill axis in world coordinates supplied by the core view projection. */
function buildHoleMarkers(scene: THREE.Scene, cabinets: CabinetView[]): void {
  const shaftGeometry = new THREE.CylinderGeometry(1, 1, 1, 12);
  const entryGeometry = new THREE.SphereGeometry(1, 10, 8);
  const tipGeometry = new THREE.ConeGeometry(1, 1, 10);
  const groups = new Map<HoleView['kind'], Array<{ hole: HoleView; start: THREE.Vector3; end: THREE.Vector3; depth: number }>>();
  for (const cab of cabinets) for (const board of cab.boards2D ?? []) for (const hole of board.holes) {
    const start = new THREE.Vector3(...hole.worldStart), end = new THREE.Vector3(...hole.worldEnd);
    const delta = end.clone().sub(start), depth = delta.length();
    if (!Number.isFinite(depth) || depth <= 0 || !Number.isFinite(hole.diameter) || hole.diameter <= 0) continue;
    const group = groups.get(hole.kind) ?? [];
    group.push({ hole, start, end, depth }); groups.set(hole.kind, group);
  }
  const up = new THREE.Vector3(0, 1, 0);
  for (const [kind, records] of groups) {
    const material = new THREE.MeshBasicMaterial({ color: HOLE_KIND_COLOR[kind], transparent: true, opacity: 0.92,
      depthTest: false, depthWrite: false, side: THREE.DoubleSide });
    const makeInstances = (geometry: THREE.BufferGeometry, name: string, matrixOf: (item: typeof records[number]) => THREE.Matrix4,
      renderOrder: number) => {
      const mesh = new THREE.InstancedMesh(geometry, material, records.length);
      records.forEach((item, index) => mesh.setMatrixAt(index, matrixOf(item)));
      mesh.instanceMatrix.needsUpdate = true; mesh.computeBoundingSphere(); mesh.renderOrder = renderOrder;
      mesh.userData.holeViews = records.map(item => item.hole); mesh.userData.holeMarker = true; mesh.name = name;
      scene.add(mesh);
    };
    makeInstances(shaftGeometry, `holes:${kind}`, ({ start, end, depth, hole }) => {
      const direction = end.clone().sub(start).normalize();
      const radius = Math.max(hole.diameter / 2, 1.5);
      return new THREE.Matrix4().compose(start.clone().add(end).multiplyScalar(0.5),
        new THREE.Quaternion().setFromUnitVectors(up, direction), new THREE.Vector3(radius, depth, radius));
    }, 20);
    makeInstances(entryGeometry, `hole-entries:${kind}`, ({ start, hole }) => {
      const radius = Math.max(hole.diameter / 2, 1.5);
      return new THREE.Matrix4().compose(start, new THREE.Quaternion(), new THREE.Vector3(radius, radius, radius));
    }, 21);
    makeInstances(tipGeometry, `hole-directions:${kind}`, ({ end, start, depth, hole }) => {
      const direction = end.clone().sub(start).normalize();
      const radius = Math.max(hole.diameter / 2, 1.5);
      const arrowLength = Math.max(0.5, Math.min(7, depth * 0.22));
      return new THREE.Matrix4().compose(end.clone().addScaledVector(direction, -arrowLength / 2),
        new THREE.Quaternion().setFromUnitVectors(up, direction),
        new THREE.Vector3(Math.max(2.5, radius * 0.82), arrowLength, Math.max(2.5, radius * 0.82)));
    }, 22);
  }
}

export function buildScene(cab: CabinetView | CabinetView[], opts: SceneOptions = {}): THREE.Scene {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf5f2ec);
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9a938a, 0.45));
  const sun = new THREE.DirectionalLight(0xffffff, 1.1);
  sun.position.set(600, 1200, 900);
  sun.castShadow = true;
  // 阴影相机覆盖多柜组合（4200mm 级柜组）；PCFSoft 柔化由 mapSize 决定，radius 对其无效（T7 挂账已删）
  sun.shadow.camera.left = -3000; sun.shadow.camera.right = 3000;
  sun.shadow.camera.top = 3000; sun.shadow.camera.bottom = -3000;
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 20000;
  // R25 视觉3：斜向条纹=阴影自遮挡（acne）。场景单位 mm、板厚 18mm——
  // 提 mapSize + mm 级 normalBias（1.5mm）把表面 acne 推出板面，bias 微负防 peter-panning
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0002;
  sun.shadow.normalBias = 1.5;
  scene.add(sun);

  // 多柜数组 = 整体组合视图数据（T8 单柜↔整体切换直接用）；evalError 柜跳过（按柜降级，spec §7）
  for (const c of Array.isArray(cab) ? cab : [cab]) {
    if (c.evalError) continue;
    buildCabinet(scene, c, opts);
  }
  if (opts.holeInspection) buildHoleMarkers(scene, Array.isArray(cab) ? cab.filter(c => !c.evalError) : [cab]);
  if (opts.hideDoors) setDoorsVisible(scene, false);
  return scene;
}

// 只动 kind=door 的 mesh（旧 role=front 同时含门与背，不得整组隐藏，spec §5）；返回影响数
export function setDoorsVisible(root: THREE.Object3D, visible: boolean): number {
  let n = 0;
  root.traverse(o => {
    const m = o as THREE.Mesh;
    if (m.isMesh && (m.userData as { kind?: string }).kind === 'door') { m.visible = visible; n++; }
  });
  return n;
}

// ---------- 观察交互（spec §5：标准视角 / 点选高亮 / picking） ----------

export type StdView = 'front' | 'top' | 'left' | 'iso';

// 标准视角机位：target=包围盒中心；front=+Z 平视，top=+Y 俯视，left=−X，iso=东南等轴（+X+Y+Z）
export function frameView(camera: THREE.PerspectiveCamera, controls: OrbitControls,
                          bounds: THREE.Box3 | null, v: StdView): void {
  const c = new THREE.Vector3(0, 300, 0);
  let r = 600;                                    // 空场景缺省半径（与 frameCamera 缺省机位同量级）
  if (bounds && !bounds.isEmpty()) {
    bounds.getCenter(c);
    const s = bounds.getSize(new THREE.Vector3());
    r = Math.max(s.x, s.y, s.z, 1);
  }
  switch (v) {
    case 'front': camera.position.set(c.x, c.y, c.z + r * 5 / 3); break;
    case 'top':   camera.position.set(c.x, c.y + r * 5 / 3, c.z); break;
    case 'left':  camera.position.set(c.x - r * 5 / 3, c.y, c.z); break;
    case 'iso':   camera.position.set(c.x + r * 4 / 3, c.y + r, c.z + r * 5 / 3); break;
  }
  controls.target.copy(c);
  controls.update();
}

const HIGHLIGHT_EMISSIVE = 0x3a6fd8;  // 选中板件 emissive 高亮（蓝调，柔光下可辨）

// emissive 高亮/清除：按 userData.entityId 匹配，其余板件 emissive 归零（材质 emissive 默认黑）
export function highlight(scene: THREE.Scene, entityId: string | null): void {
  scene.traverse(o => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    const mat = m.material as THREE.MeshStandardMaterial;
    if (!(mat instanceof THREE.MeshStandardMaterial)) return;
    const hit = entityId !== null && (m.userData as { entityId?: string }).entityId === entityId;
    mat.emissive.setHex(hit ? HIGHLIGHT_EMISSIVE : 0x000000);
  });
}

// 左键点选：raycast 命中带 entityId 的可见 mesh → onPick(entityId)，点空/命中隐藏件 → onPick(null)。
// 返回注销函数。拖拽（down→click 位移 >4px，如 OrbitControls 旋转）不触发。
export function attachPicking(dom: HTMLElement, camera: THREE.Camera, scene: THREE.Scene,
                              onPick: (entityId: string | null) => void,
                              onPickHole?: (hole: HoleView) => void,
                              onPanelContextMenu?: (entityId: string, request: ContextMenuRequest) => void): () => void {
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let downX = 0, downY = 0;
  let rightDownX = 0, rightDownY = 0;
  const onDown = (e: PointerEvent) => {
    downX = e.clientX; downY = e.clientY;
    if (e.button === 2) { rightDownX = e.clientX; rightDownY = e.clientY; }
  };
  const intersectionsAt = (clientX: number, clientY: number): THREE.Intersection[] => {
    const rect = dom.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    ndc.set(((clientX - rect.left) / rect.width) * 2 - 1,
            -((clientY - rect.top) / rect.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    return ray.intersectObjects(scene.children, true).filter(h => {
      // 自身或祖先被隐藏（隐门）即不可点
      let o: THREE.Object3D | null = h.object;
      while (o) { if (o.visible === false) return false; o = o.parent; }
      return true;
    });
  };
  const onClick = (e: MouseEvent) => {
    if (e.button !== 0) return;
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 4) return;  // 拖拽不算点选
    const intersections = intersectionsAt(e.clientX, e.clientY);
    const holeHit = intersections.find(h => {
      const data = h.object.userData as { holeView?: HoleView; holeViews?: HoleView[] };
      return data.holeView !== undefined || (data.holeViews !== undefined && h.instanceId !== undefined);
    });
    if (holeHit) {
      const data = holeHit.object.userData as { holeView?: HoleView; holeViews?: HoleView[] };
      const hole = data.holeView ?? data.holeViews?.[holeHit.instanceId!];
      if (!hole) return;
      if (onPickHole) onPickHole(hole); else onPick(hole.boardId);
      return;
    }
    const hit = intersections.find(h => (h.object.userData as { entityId?: string }).entityId !== undefined);
    onPick(hit ? (hit.object.userData as { entityId: string }).entityId : null);
  };
  const onContextMenu = (e: MouseEvent) => {
    if (e.button !== 2 || !onPanelContextMenu) return;
    // 右键拖动画布仍由 OrbitControls 处理；轻点命中板件才打开对象菜单。
    if (Math.hypot(e.clientX - rightDownX, e.clientY - rightDownY) > 4) return;
    const hit = intersectionsAt(e.clientX, e.clientY)
      .find(h => (h.object.userData as { entityId?: string }).entityId !== undefined);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    onPanelContextMenu((hit.object.userData as { entityId: string }).entityId,
      { x: e.clientX, y: e.clientY });
  };
  dom.addEventListener('pointerdown', onDown);
  dom.addEventListener('click', onClick);
  dom.addEventListener('contextmenu', onContextMenu);
  return () => {
    dom.removeEventListener('pointerdown', onDown);
    dom.removeEventListener('click', onClick);
    dom.removeEventListener('contextmenu', onContextMenu);
  };
}

// 释放场景内所有 geometry 与材质；箭头纹理是模块级缓存，不随场景 dispose
export function disposeScene(scene: THREE.Scene) {
  scene.traverse(o => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
    for (const mat of mats) mat.dispose();
  });
}

export interface CanvasHandle {
  update(cab: CabinetView | CabinetView[]): void;  // 单柜或整体柜组（T7 已支持数组）
  setOptions(opts: SceneOptions): void;            // 隐门/纹向等开关，原地重建场景不动相机
  frame(v: StdView): void;                         // 标准视角机位
  setSelected(entityId: string | null): void;      // 点选高亮（emissive）
  dispose(): void;
}

export interface CanvasMountOptions {
  onPick?: (entityId: string | null) => void;      // 左键点选回调（spec §5）
  onPickHole?: (hole: HoleView) => void;
  onPanelContextMenu?: (entityId: string, request: ContextMenuRequest) => void;
}

// 渲染循环 + OrbitControls；update 在柜体/开关/视角变化时重建或重取景
export function mountCanvas(el: HTMLElement, mountOpts: CanvasMountOptions = {}): CanvasHandle {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(el.clientWidth || 800, el.clientHeight || 600);
  renderer.shadowMap.enabled = true;                      // spec §4：柔光阴影
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  el.appendChild(renderer.domElement);

  const camera = new THREE.PerspectiveCamera(
    50, (el.clientWidth || 800) / (el.clientHeight || 600), 1, 100000);
  const controls = new OrbitControls(camera, renderer.domElement);
  // 用户手动转/缩过视角后就不再自动取景（转屏只改宽高比，不动人家调好的机位）
  let userMoved = false;
  controls.addEventListener('start', () => { userMoved = true; });

  // 跟随容器尺寸（手机转屏 / 窄屏切回「模型」栏 / 桌面拖窗）。
  // 挂载瞬间容器可能还是 0×0，没有这个就会一直用 800×600 的兜底尺寸，画面糊成一片。
  // 尺寸变化时只在"用户还没手动转过视角"的情况下重新取景——否则转屏会把人家调好的机位顶掉。
  let sized = { w: 0, h: 0 };
  const fit = (): void => {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h || (w === sized.w && h === sized.h)) return;
    sized = { w, h };
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!userMoved) frameCamera();   // 函数声明在同一作用域，RO 回调时早已初始化
  };
  const observer = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(() => fit());
  observer?.observe(el);
  const onResize = () => fit();
  window.addEventListener('resize', onResize);

  const scene = new THREE.Scene();
  let bounds: THREE.Box3 | null = null;
  let current: CabinetView | CabinetView[] | null = null;
  let opts: SceneOptions = {};
  let selected: string | null = null;

  const detachPicking = mountOpts.onPick || mountOpts.onPickHole || mountOpts.onPanelContextMenu
    ? attachPicking(renderer.domElement, camera, scene, mountOpts.onPick ?? (() => {}), mountOpts.onPickHole,
      mountOpts.onPanelContextMenu)
    : null;

  // R25 视觉2 + R25-3：AABB 取景——相机朝向只取决于 ISO_DIR，先置单位距离取右/上基，
  // 再对包围盒 8 角点逐点精确透视拟合：角点 q（相对目标中心）要求
  //   d ≥ q·D + M·|q·R|/tan(h半) 且 d ≥ q·D + M·|q·U|/tan(v半)，并满足近裁面。
  // 取 8 角点最大值。透视下近端角点横向放大不可忽略，正交近似会把长柜右端裁出视口。
  // 稳定边距比例（FIT_MARGIN）与柜型/长宽比无关：普通柜与 4200 长柜留一致留白。
  const FIT_MARGIN = 1.22;
  const ISO_DIR = new THREE.Vector3(0.9, 0.7, 1.2).normalize();  // 东南等轴观察方向
  function frameCamera() {
    if (!bounds || bounds.isEmpty()) {
      camera.position.set(900, 900, 1300); // 东南等轴缺省视角
      controls.target.set(0, 300, 0);
    } else {
      const c = bounds.getCenter(new THREE.Vector3());
      camera.position.copy(c).add(ISO_DIR);   // 单位距离处定向，取相机右/上基（世界系）
      camera.lookAt(c);
      camera.updateMatrixWorld();
      const e = camera.matrixWorld.elements;
      const right = new THREE.Vector3(e[0]!, e[1]!, e[2]!);
      const up = new THREE.Vector3(e[4]!, e[5]!, e[6]!);
      const vHalf = THREE.MathUtils.degToRad(camera.fov) / 2;
      const tanV = Math.tan(vHalf);
      const tanH = Math.tan(Math.atan(tanV * camera.aspect));
      let dist = camera.near + 1;
      const q = new THREE.Vector3();
      for (const sx of [bounds.min.x, bounds.max.x])
        for (const sy of [bounds.min.y, bounds.max.y])
          for (const sz of [bounds.min.z, bounds.max.z]) {
            q.set(sx, sy, sz).sub(c);
            const along = q.dot(ISO_DIR);   // 角点朝相机方向的深度偏移
            dist = Math.max(dist,
              along + FIT_MARGIN * Math.abs(q.dot(right)) / tanH,
              along + FIT_MARGIN * Math.abs(q.dot(up)) / tanV,
              along + camera.near + 1);
          }
      camera.position.copy(c).addScaledVector(ISO_DIR, dist);
      controls.target.copy(c);
    }
    controls.update();
  }

  // 重建场景内容；frame=false 时保留当前机位（开关切换不跳视角）
  function rebuild(frame: boolean) {
    if (!current) return;
    disposeScene(scene);
    scene.clear();
    const fresh = buildScene(current, opts);
    scene.background = fresh.background;   // buildScene 的浅色底（scene 其余属性不用复制）
    scene.add(...fresh.children);
    fresh.clear();
    // bounds 只统计板件 mesh（userData.entityId）：光源位置/箭头贴板等不进取景盒
    const b = new THREE.Box3();
    scene.traverse(o => {
      const m = o as THREE.Mesh;
      if (m.isMesh && (m.userData as { entityId?: string }).entityId) b.expandByObject(m);
    });
    bounds = b;
    if (selected) highlight(scene, selected);
    if (frame) frameCamera();
  }

  let raf = 0;
  const loop = () => {
    controls.update();
    renderer.render(scene, camera);
    raf = requestAnimationFrame(loop);
  };

  return {
    update(cab: CabinetView | CabinetView[]) {
      current = cab;
      fit();                               // 数据到达前先把画布对到容器真尺寸（取景要用 aspect）
      rebuild(true);                       // 柜体/柜组变化 = 数据变化，重新自动取景
      if (!raf) loop();
    },
    setOptions(o: SceneOptions) {
      opts = { ...opts, ...o };
      rebuild(false);
    },
    frame(v: StdView) {
      frameView(camera, controls, bounds, v);
    },
    setSelected(entityId: string | null) {
      selected = entityId;
      highlight(scene, entityId);
    },
    dispose() {
      detachPicking?.();
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
      controls.dispose();
      cancelAnimationFrame(raf);
      raf = 0;
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
