import { sha256Text } from '../../core/sha256';

// UTF-8与Node createHash.update(text)一致；普通HTTP使用同一离线实现，不访问网络。
export async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return sha256Text(text);
  const bytes = new TextEncoder().encode(text), digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
