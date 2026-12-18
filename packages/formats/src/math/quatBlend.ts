// The engine's quaternion blend, qpul 0x00036A70 (matched in the recompilation's zmath.cpp;
// animation-runtime.md, "The interpolator"). Used by the animation codec, bone cross-fades and
// matrix/position keys.

const f = Math.fround;
/** g_qpul_SqrtHalf: (float)sqrt(0.5). */
const HALF_SQRT = f(Math.sqrt(0.5));

/** Quaternion normalise 0x00036070 (a zero quaternion is left alone). */
export function normalizeQuat(q: number[]): void {
  const len = Math.sqrt(q[0]! * q[0]! + q[1]! * q[1]! + q[2]! * q[2]! + q[3]! * q[3]!);
  if (len === 0) return;
  const inv = 1 / len;
  for (let i = 0; i < 4; i++) q[i] = f(q[i]! * inv);
}

/**
 * Not a true slerp: take the shorter arc; while the ends are further apart than cos 0.9, bisect up
 * to three times (normalised midpoint, keeping the half t falls in); then blend the remaining ends
 * linearly and normalise. Quaternions are (x, y, z, w).
 */
export function quatBlend(a: ArrayLike<number>, b: ArrayLike<number>, t: number): number[] {
  let q0 = [a[0]!, a[1]!, a[2]!, a[3]!];
  let q1 = [b[0]!, b[1]!, b[2]!, b[3]!];
  // d is a stored float local.
  let d = f(q1[0]! * q0[0]! + q1[1]! * q0[1]! + q1[2]! * q0[2]! + q1[3]! * q0[3]!);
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
    d = f((d + 1) * s);
    t += t;
  }
  const out = q0.map((v, i) => f(v * (1 - t) + q1[i]! * t));
  normalizeQuat(out);
  return out;
}
