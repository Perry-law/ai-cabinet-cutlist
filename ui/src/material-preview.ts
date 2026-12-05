import * as THREE from 'three';
import type { PanelKind } from '../../core/module';

let woodTexture: THREE.Texture | null = null;

function defaultWoodTexture(): THREE.Texture {
  if (woodTexture) return woodTexture;
  const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 256;
  const context = canvas.getContext('2d');
  if (!context) {
    const data = new Uint8Array([216, 190, 150, 255]);
    woodTexture = new THREE.DataTexture(data, 1, 1); woodTexture.colorSpace = THREE.SRGBColorSpace;
    return woodTexture;
  }
  context.fillStyle = '#d8bd93'; context.fillRect(0, 0, 128, 256);
  for (let x = 0; x < 128; x += 2) {
    const shade = 52 + Math.round(22 * (Math.sin(x * 0.19) + Math.sin(x * 0.47)) / 2);
    context.strokeStyle = `rgba(111,75,42,${Math.max(0.04, shade / 255)})`;
    context.lineWidth = 0.6 + (Math.sin(x * 0.31) + 1) * 0.45;
    context.beginPath();
    for (let y = 0; y <= 256; y += 8) {
      const px = x + Math.sin(y * 0.035 + x * 0.16) * 2.2;
      if (y === 0) context.moveTo(px, y); else context.lineTo(px, y);
    }
    context.stroke();
  }
  woodTexture = new THREE.CanvasTexture(canvas);
  woodTexture.colorSpace = THREE.SRGBColorSpace;
  woodTexture.wrapS = woodTexture.wrapT = THREE.RepeatWrapping;
  return woodTexture;
}

export function createPreviewMaterial(kind: PanelKind,
  parameters: THREE.MeshStandardMaterialParameters): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ ...parameters, map: kind === 'door' ? null : defaultWoodTexture() });
}
