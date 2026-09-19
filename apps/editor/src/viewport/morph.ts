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
