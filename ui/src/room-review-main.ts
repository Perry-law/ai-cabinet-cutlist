import { assertRoomReview, roomReviewHash, type RoomReview } from '../../core/room-review';
import { buildRoomScene } from './room-review-scene';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Box3, PerspectiveCamera, Vector3, WebGLRenderer } from 'three';

const element = (document: Document, tag: string, text: string, attrs: Record<string, string> = {}) => {
  const el = document.createElement(tag); el.textContent = text;
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
};

export function renderRoomReview(document: Document, review: RoomReview): ReturnType<typeof buildRoomScene> | undefined {
  const root = document.querySelector<HTMLElement>('#room'); if (!root) return undefined;
  root.replaceChildren(); root.setAttribute('data-input-hash', roomReviewHash(review));
  root.append(element(document, 'h1', `房间复核：${review.roomId}`),
    element(document, 'p', '房间展示复核，不是拆单生产包；未核尺寸和工艺保持待核。'));
  const sources = element(document, 'section', '', { 'data-section': 'sources' });
  sources.append(element(document, 'h2', '来源与版本'));
  for (const source of review.sources) sources.append(element(document, 'div',
    `${source.kind} · ${source.path} · ${source.confirmedBy ? '已确认' : '待确认'}`, { 'data-kind': source.kind }));
  root.append(sources);
  const scene = buildRoomScene(review);
  const objects = element(document, 'section', '', { 'data-section': 'objects' });
  objects.append(element(document, 'h2', '对象与图层'));
  for (const object of review.objects) {
    const unknown = object.dimensionStatus === 'unknown' || !object.transformId;
    const row = element(document, 'div', '', { ...(unknown ? { 'data-status': 'unknown' } : {}) });
    if (object.box) {
      const label = element(document, 'label', '');
      const toggle = element(document, 'input', '', { type: 'checkbox', 'data-layer': object.objectId }) as HTMLInputElement;
      toggle.checked = review.coverage.displayed.includes(object.objectId);
      toggle.addEventListener('change', () => { const mesh = scene.objects.get(object.objectId); if (mesh) mesh.visible = toggle.checked; });
      label.append(toggle, document.createTextNode(object.label)); row.append(label);
    } else row.append(element(document, 'span', `${object.label} · 待核/未进入房间坐标`));
    objects.append(row);
  }
  root.append(objects);
  const coverage = element(document, 'section', '', { 'data-section': 'coverage' });
  coverage.append(element(document, 'h2', '覆盖与未决'),
    element(document, 'pre', JSON.stringify(review.coverage, null, 2)));
  for (const issue of review.issues) coverage.append(element(document, 'div',
    `${issue.status === 'open' ? '待处理' : '已答复'}：${issue.title} · ${issue.detail}`, { 'data-issue': issue.issueId }));
  root.append(coverage);
  return scene;
}

function show3D(view: ReturnType<typeof buildRoomScene>): void {
  const canvas = document.querySelector<HTMLCanvasElement>('#room-canvas'); if (!canvas) return;
  const { scene } = view, renderer = new WebGLRenderer({ canvas });
  renderer.setSize(900, 520, false);
  const camera = new PerspectiveCamera(45, 900 / 520, 1, 100000);
  const bounds = new Box3().setFromObject(scene), center = bounds.isEmpty() ? new Vector3() : bounds.getCenter(new Vector3());
  const size = bounds.isEmpty() ? 1000 : bounds.getSize(new Vector3()).length();
  camera.position.copy(center).add(new Vector3(size, size, size)); camera.lookAt(center);
  const controls = new OrbitControls(camera, canvas); controls.target.copy(center); controls.update();
  const render = () => renderer.render(scene, camera); controls.addEventListener('change', render); render();
}

const input = document.querySelector<HTMLInputElement>('#room-file');
input?.addEventListener('change', () => {
  const file = input.files?.[0]; if (!file) return;
  const reader = new FileReader();
  reader.addEventListener('load', () => {
    try {
      const review = assertRoomReview(JSON.parse(String(reader.result)));
      const view = renderRoomReview(document, review); if (view) show3D(view);
    } catch (error) {
      const root = document.querySelector('#room'); if (root) root.textContent = error instanceof Error ? error.message : String(error);
    }
  });
  reader.readAsText(file);
});
