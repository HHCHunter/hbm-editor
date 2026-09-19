// Engine vector and 3×3 helpers, on matrices as the engine stores them (m_mMat: the rotation's
// rows reversed and transposed, so R = (J·A)ᵀ; see gms placements). Each is a literal port of the
// zmath routine named, with single-precision stores.

const f = Math.fround;

/** M33 reset 0x00036E00: the engine's identity in stored form. */
export const RAW_IDENTITY: readonly number[] = [0, 0, 1, 0, 1, 0, 1, 0, 0];

/** vmmul 0x00029130: v = v0·row2 + v1·row1 + v2·row0 (R·v). */
export function vmmul(v: number[], m: ArrayLike<number>): void {
  const [x, y, z] = v as [number, number, number];
  for (let k = 0; k < 3; k++) v[k] = f(x * m[6 + k]! + y * m[3 + k]! + z * m[k]!);
}

/** vmtmul 0x000290C0: v = (v·row2, v·row1, v·row0) (Rᵀ·v). */
export function vmtmul(v: number[], m: ArrayLike<number>): void {
  const [x, y, z] = v as [number, number, number];
  for (let k = 0; k < 3; k++) {
    const r = (2 - k) * 3;
    v[k] = f(x * m[r]! + y * m[r + 1]! + z * m[r + 2]!);
  }
}

/** 0x00036D50: every stored row of `m` through vmmul by `r`. */
export function rowsMul(m: number[], r: ArrayLike<number>): void {
  for (const at of [6, 3, 0]) {
    const row = m.slice(at, at + 3);
    vmmul(row, r);
    m.splice(at, 3, ...row);
  }
}

/** 0x00036D20: every stored row of `m` through vmtmul by `r`. */
export function rowsTMul(m: number[], r: ArrayLike<number>): void {
  for (const at of [6, 3, 0]) {
    const row = m.slice(at, at + 3);
    vmtmul(row, r);
    m.splice(at, 3, ...row);
  }
}

/** Quaternion (x, y, z, w) to a stored matrix, 0x00035DE0. */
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

/** Quaternion normalise 0x00036070 (a zero quaternion is left alone). */
function normalize(q: number[]): void {
  const len = Math.sqrt(q[0]! * q[0]! + q[1]! * q[1]! + q[2]! * q[2]! + q[3]! * q[3]!);
  if (len === 0) return;
  const inv = 1 / len;
  for (let i = 0; i < 4; i++) q[i] = f(q[i]! * inv);
}

const HALF_SQRT = Math.sqrt(0.5);

/**
 * Quaternion blend 0x00036A70: take the shorter arc; while the ends are further apart than
 * cos 0.9, bisect up to three times (normalised midpoint, keeping the half t falls in); then
 * blend the remaining ends linearly and normalise.
 */
export function slerp(a: ArrayLike<number>, b: ArrayLike<number>, t: number): number[] {
  let q0 = Array.from({ length: 4 }, (_, i) => a[i]!);
  let q1 = Array.from({ length: 4 }, (_, i) => b[i]!);
  let d = q1[0]! * q0[0]! + q1[1]! * q0[1]! + q1[2]! * q0[2]! + q1[3]! * q0[3]!;
  if (d < 0) {
    q1 = q1.map((v) => -v);
    d = -d;
  }
  for (let n = 3; d < 0.9 && n > 0; n--) {
    const s = HALF_SQRT / Math.sqrt(d + 1);
    const mid = q0.map((v, i) => f((q1[i]! + v) * s));
    if (t < 0.5) q1 = mid;
    else {
      q0 = mid;
      t -= 0.5;
    }
    d = (d + 1) * s;
    t += t;
  }
  const out = q0.map((v, i) => f(v * (1 - t) + q1[i]! * t));
  normalize(out);
  return out;
}
