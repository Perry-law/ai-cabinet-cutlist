import { BoxGeometry, Matrix4, Mesh, MeshBasicMaterial, Scene } from 'three';
import type { RoomReview } from '../../core/room-review';

export function buildRoomScene(review: RoomReview): { scene: Scene; objects: Map<string, Mesh> } {
  const scene = new Scene(), objects = new Map<string, Mesh>();
  const transforms = new Map(review.transforms.map(transform => [transform.transformId, transform]));
  for (const object of review.objects) {
    if (!object.box || !object.transformId) continue;
    const transform = transforms.get(object.transformId);
    if (!transform?.matrix || transform.status !== 'confirmed' || transform.unit !== 'mm') continue;
    const size = object.box.size;
    const mesh = new Mesh(new BoxGeometry(size[0], size[1], size[2]),
      new MeshBasicMaterial({ color: object.kind === 'wall' ? 0x9aa0a6 : 0x4f7a65, wireframe: object.presentation !== 'confirmed' }));
    mesh.name = object.objectId;
    mesh.visible = review.coverage.displayed.includes(object.objectId);
    mesh.position.set(...object.box.center);
    mesh.applyMatrix4(new Matrix4().fromArray(transform.matrix));
    scene.add(mesh); objects.set(object.objectId, mesh);
  }
  return { scene, objects };
}
