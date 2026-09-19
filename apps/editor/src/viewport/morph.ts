/**
 * Skin a part's bind-pose vertices: each is moved by its palette bones' skinning transforms (12
 * floats per bone: a row-major 3×3 on column vectors, then the translation), weighted. A part
 * without weights follows its first palette bone. Normals take the rotation only and are
 * renormalised.
 */
export function skinVertices(
  src: Float32Array,
  weights: Float32Array | null,
  slots: Uint8Array | null,
  palette: readonly number[],
  skins: Float32Array,
  out: Float32Array,
  normals: boolean,
): void {
  const count = src.length / 3;
  for (let v = 0; v < count; v++) {
    const x = src[v * 3]!;
    const y = src[v * 3 + 1]!;
    const z = src[v * 3 + 2]!;
    let ox = 0;
    let oy = 0;
    let oz = 0;
    for (let k = 0; k < 4; k++) {
      const w = weights ? weights[v * 4 + k]! : k === 0 ? 1 : 0;
      if (w === 0) continue;
      const bone = palette[slots ? slots[v * 4 + k]! : 0];
      if (bone === undefined) continue;
      const s = bone * 12;
      ox += w * (skins[s]! * x + skins[s + 1]! * y + skins[s + 2]! * z + (normals ? 0 : skins[s + 9]!));
      oy += w * (skins[s + 3]! * x + skins[s + 4]! * y + skins[s + 5]! * z + (normals ? 0 : skins[s + 10]!));
      oz += w * (skins[s + 6]! * x + skins[s + 7]! * y + skins[s + 8]! * z + (normals ? 0 : skins[s + 11]!));
    }
    if (normals) {
      const len = Math.hypot(ox, oy, oz) || 1;
      ox /= len;
      oy /= len;
      oz /= len;
    }
    out[v * 3] = ox;
    out[v * 3 + 1] = oy;
    out[v * 3 + 2] = oz;
  }
}

/**
 * One vertex-animation frame blended from a part's stored frames, as the engine's old-mesh draw
 * code does: key ⌊k⌋ towards min(⌊k⌋ + 1, frames − 1) by the fraction. `frames` holds
 * `count` floats per frame, frame after frame.
 */
export function blendFrames(frames: Float32Array, count: number, frameCount: number, key: number, out: Float32Array): void {
  const last = frameCount - 1;
  const k = Math.min(Math.max(key, 0), last);
  const a = Math.trunc(k);
  const b = Math.min(a + 1, last);
  const t = k - a;
  const ao = a * count;
  const bo = b * count;
  if (t === 0 || a === b) {
    out.set(frames.subarray(ao, ao + count));
    return;
  }
  for (let i = 0; i < count; i++) out[i] = frames[ao + i]! + (frames[bo + i]! - frames[ao + i]!) * t;
}
