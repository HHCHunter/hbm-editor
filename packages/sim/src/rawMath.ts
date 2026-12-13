// Engine vector and 3Ã—3 helpers, on matrices as the engine stores them (m_mMat: the rotation's
// rows reversed and transposed, so R = (JÂ·A)áµ€; see gms placements). Each is a literal port of the
// zmath routine named, with single-precision stores.

const f = Math.fround;

/** mreset 0x00036E00: the engine's identity in stored form. */
export const RAW_IDENTITY: readonly number[] = [0, 0, 1, 0, 1, 0, 1, 0, 0];

/** vmmul 0x00029130: v = v0Â·row2 + v1Â·row1 + v2Â·row0 (RÂ·v). */
export function vmmul(v: number[], m: ArrayLike<number>): void {
  const [x, y, z] = v as [number, number, number];
  for (let k = 0; k < 3; k++) v[k] = f(x * m[6 + k]! + y * m[3 + k]! + z * m[k]!);
}

/** vmtmul 0x000290C0: v = (vÂ·row2, vÂ·row1, vÂ·row0) (Ráµ€Â·v). */
export function vmtmul(v: number[], m: ArrayLike<number>): void {
  const [x, y, z] = v as [number, number, number];
  for (let k = 0; k < 3; k++) {
    const r = (2 - k) * 3;
    v[k] = f(x * m[r]! + y * m[r + 1]! + z * m[r + 2]!);
  }
}

/** mmmul 0x00036D50 (matched): every stored row of `m` through vmmul by `r`. */
export function rowsMul(m: number[], r: ArrayLike<number>): void {
  for (const at of [6, 3, 0]) {
    const row = m.slice(at, at + 3);
    vmmul(row, r);
    m.splice(at, 3, ...row);
  }
}

/** mmtmul 0x00036D20 (matched): every stored row of `m` through vmtmul by `r`. */
export function rowsTMul(m: number[], r: ArrayLike<number>): void {
  for (const at of [6, 3, 0]) {
    const row = m.slice(at, at + 3);
    vmtmul(row, r);
    m.splice(at, 3, ...row);
  }
}

/** quattomat 0x00035DE0: quaternion (x, y, z, w) to a stored matrix. */
export function quatToRaw(q: ArrayLike<number>): number[] {
  const [x, y, z, w] = [q[0]!, q[1]!, q[2]!, q[3]!];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const wx = x2 * w;
  const wy = y2 * w;
  const wz = z2 * w;
  const xx = x2 * x;
  const xy = y2 * x;
  const xz = z2 * x;
  const yy = y2 * y;
  const yz = z2 * y;
  const zz = z2 * z;
  return [xz + wy, yz - wx, 1 - (xx + yy), xy - wz, 1 - (xx + zz), yz + wx, 1 - (yy + zz), xy + wz, xz - wy].map(f);
}

/** The engine's quaternion blend 0x00036A70; it lives with the animation codec, which uses it too. */
export { quatBlend as slerp } from '@hbm/formats';
