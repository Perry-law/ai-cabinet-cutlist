import * as THREE from 'three';
import type { ModuleMeta } from './form';
import { buildScene, disposeScene } from './canvas3d';

// One shared offscreen renderer per synchronous card batch; no per-card animation/context.
const WIDTH = 208, HEIGHT = 120, MAX_CACHE = 64;
type Rasterize = (scene: THREE.Scene, camera: THREE.Camera) => string;
let renderer: THREE.WebGLRenderer | null = null;
function rasterize(scene: THREE.Scene, camera: THREE.Camera): string {
  if (!renderer) {
    const current = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer = current;
    queueMicrotask(() => {
      current.dispose(); current.forceContextLoss();
      if (renderer === current) renderer = null;
    });
    current.setPixelRatio(2); current.setSize(WIDTH, HEIGHT, false);
    current.outputColorSpace = THREE.SRGBColorSpace;
    current.toneMapping = THREE.ACESFilmicToneMapping; current.toneMappingExposure = 1;
  }
  renderer.render(scene, camera);
  return renderer.domElement.toDataURL('image/png');
}

export function createModuleThumbnails(render: Rasterize = rasterize): (meta: ModuleMeta) => HTMLElement {
const images = new Map<string, string>();
function imageOf(meta: ModuleMeta): string {
  if (meta.preview?.status !== 'ready') throw new Error('模板预览数据不可用');
  const cabinet = meta.preview.cabinet;
  if (cabinet.moduleHash !== meta.moduleHash || cabinet.moduleId !== meta.id || cabinet.moduleVersion !== meta.version)
    throw new Error('模板与预览指纹不一致');
  // Include evaluated geometry/defaults: old templates cannot reuse an unrelated image.
  const key = 'structure-png-v1:' + JSON.stringify(meta.preview);
  const cached = images.get(key);
  if (cached) {
    images.delete(key); images.set(key, cached);
    return cached;
  }
  if (cabinet.evalError || !cabinet.totalCount || cabinet.totalCount !== cabinet.locatedCount || cabinet.outlineSimplified3D)
    throw new Error('模板预览未完整定位或几何只能简化显示');
  let scene: THREE.Scene | undefined;
  try {
    scene = buildScene(cabinet, { hideDoors: true });
    // Bounds include doors, so open/closed templates use the same framing policy.
    const bounds = new THREE.Box3();
    for (const entity of cabinet.entities) {
      if (!entity.located || ![...entity.center, ...entity.size3d].every(Number.isFinite) || entity.size3d.some(n => n <= 0))
        throw new Error('模板预览几何无效');
      const center = new THREE.Vector3(...entity.center), half = new THREE.Vector3(...entity.size3d).multiplyScalar(0.5);
      bounds.expandByPoint(center.clone().sub(half)); bounds.expandByPoint(center.clone().add(half));
    }
    const target = bounds.getCenter(new THREE.Vector3()), radius = bounds.getSize(new THREE.Vector3()).length() / 2;
    if (!Number.isFinite(radius) || radius <= 0) throw new Error('模板预览范围无效');
    const aspect = WIDTH / HEIGHT;
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, radius * 0.01, radius * 12);
    camera.position.copy(target).add(new THREE.Vector3(1.2, 0.9, 1.5).normalize().multiplyScalar(radius * 5));
    camera.lookAt(target); camera.updateMatrixWorld();
    let extentX = 0, extentY = 0;
    for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) for (const z of [bounds.min.z, bounds.max.z]) {
      const point = new THREE.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      extentX = Math.max(extentX, Math.abs(point.x)); extentY = Math.max(extentY, Math.abs(point.y));
    }
    const span = Math.max(extentY, extentX / aspect) * 1.12;
    camera.left = -span * aspect; camera.right = span * aspect; camera.top = span; camera.bottom = -span;
    camera.updateProjectionMatrix();
    const url = render(scene, camera);
    if (!url.startsWith('data:image/png;base64,') || url.length < 30) throw new Error('模板预览渲染失败');
    images.set(key, url);
    while (images.size > MAX_CACHE) images.delete(images.keys().next().value!);
    return url;
  } finally {
    if (scene) disposeScene(scene);
  }
}

return function moduleThumbnail(meta: ModuleMeta): HTMLElement {
  const box = document.createElement('div'); box.className = 'module-thumbnail';
  box.setAttribute('role', 'img');
  try {
    const image = document.createElement('img'); image.src = imageOf(meta); image.alt = '';
    image.width = WIDTH; image.height = HEIGHT; image.draggable = false;
    box.append(image);
    const hasDoor = meta.preview?.status === 'ready' && meta.preview.cabinet.entities.some(entity => entity.kind === 'door');
    const caption = document.createElement('span'); caption.className = 'module-thumbnail-caption';
    caption.textContent = hasDoor ? '默认结构 · 隐门预览' : '默认结构预览';
    box.append(caption);
    box.setAttribute('aria-label', `${meta.name}，${caption.textContent}，仅供辨认结构，工艺待核`);
  } catch (error) {
    box.classList.add('unavailable'); box.textContent = '预览不可用';
    const message = meta.preview?.status === 'unavailable' ? meta.preview.message
      : error instanceof Error ? error.message : String(error);
    box.title = message; box.setAttribute('aria-label', `${meta.name}，预览不可用`);
  }
  return box;
};
}

export const moduleThumbnail = createModuleThumbnails();
