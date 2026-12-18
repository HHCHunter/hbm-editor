// The engine's quaternion and vector helpers (zmath.cpp; animation-runtime.md, "The StateFit
// helper set"), ported in retail's summation order. Quaternions are (x, y, z, w). Everything is
// computed in double, as the CRT's 53-bit x87 does, and rounded to float at each store.

const f = Math.fround;

export type Quat = [number, number, number, number];
export type Vec3 = [number, number, number];

/** qmul 0x00036160, the three-argument form: res = q1 ⊗ q2 (Hamilton). */
export function qmul(q1: ArrayLike<number>, q2: ArrayLike<number>): Quat {
  const [x1, y1, z1, w1] = [q1[0]!, q1[1]!, q1[2]!, q1[3]!];
  const [x2, y2, z2, w2] = [q2[0]!, q2[1]!, q2[2]!, q2[3]!];
  return [
    f(w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2),
    f(w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2),
    f(x1 * y2 + w1 * z2 - y1 * x2 + z1 * w2),
    f(w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2),
  ];
}

/**
 * qmul 0x000361F0, the two-argument form: q1 = q1 ⊗ q2. Only x is summed in a different order
 * from 0x00036160. Retail re-reads q2 after storing q1[0], so q1 and q2 must not alias.
 */
export function qmulInPlace(q1: ArrayLike<number>, q2: ArrayLike<number>): Quat {
  const [x1, y1, z1, w1] = [q1[0]!, q1[1]!, q1[2]!, q1[3]!];
  const [x2, y2, z2, w2] = [q2[0]!, q2[1]!, q2[2]!, q2[3]!];
  return [
    f(y1 * z2 + x1 * w2 + w1 * x2 - z1 * y2),
    f(w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2),
    f(x1 * y2 + w1 * z2 - y1 * x2 + z1 * w2),
    f(w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2),
  ];
}

/** qneg 0x00036270 / 0x00036290: the conjugate; w is untouched. */
export function qneg(q: ArrayLike<number>): Quat {
  return [-q[0]!, -q[1]!, -q[2]!, q[3]!];
}

/** qtran 0x00037410: res = R(q)·v, without normalising q. */
export function qtran(q: ArrayLike<number>, v: ArrayLike<number>): Vec3 {
  const [x, y, z, w] = [q[0]!, q[1]!, q[2]!, q[3]!];
  const [vx, vy, vz] = [v[0]!, v[1]!, v[2]!];
  const xx = f(x * x * 2), yy = f(y * y * 2), zz = f(z * z * 2);
  const xy = f(x * y * 2), xz = f(x * z * 2), yz = f(y * z * 2);
  const xw = f(x * w * 2), yw = f(y * w * 2), zw = f(z * w * 2);
  return [
    f((1 - zz - yy) * vx + (xy - zw) * vy + (xz + yw) * vz),
    f((zw + xy) * vx + (1 - zz - xx) * vy + (yz - xw) * vz),
    f((xz - yw) * vx + (yz + xw) * vy + (1 - yy - xx) * vz),
  ];
}

/** vscalar 0x000359D0: res = v·s. */
export function vscale(v: ArrayLike<number>, s: number): Vec3 {
  return [f(v[0]! * s), f(v[1]! * s), f(v[2]! * s)];
}

export function vadd(a: ArrayLike<number>, b: ArrayLike<number>): Vec3 {
  return [f(a[0]! + b[0]!), f(a[1]! + b[1]!), f(a[2]! + b[2]!)];
}

/** vsub 0x00028770: res = a − b. */
export function vsub(a: ArrayLike<number>, b: ArrayLike<number>): Vec3 {
  return [f(a[0]! - b[0]!), f(a[1]! - b[1]!), f(a[2]! - b[2]!)];
}

/** vaddscalar 0x00028690 / 0x00028130: res = b·s + a. */
export function vaddScaled(a: ArrayLike<number>, b: ArrayLike<number>, s: number): Vec3 {
  return [f(b[0]! * s + a[0]!), f(b[1]! * s + a[1]!), f(b[2]! * s + a[2]!)];
}

/** vpul 0x00028330: res = (v1 − v0)·t + v0. */
export function vlerp(v0: ArrayLike<number>, v1: ArrayLike<number>, t: number): Vec3 {
  return [f((v1[0]! - v0[0]!) * t + v0[0]!), f((v1[1]! - v0[1]!) * t + v0[1]!), f((v1[2]! - v0[2]!) * t + v0[2]!)];
}

export function vlen2(v: ArrayLike<number>): number {
  return v[0]! * v[0]! + v[1]! * v[1]! + v[2]! * v[2]!;
}

export function vlen(v: ArrayLike<number>): number {
  return Math.sqrt(vlen2(v));
}

/** vdist2 0x000369E0: |a − b|², the difference rounded to float first. */
export function vdist2(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const d = vsub(a, b);
  return d[2] * d[2] + d[1] * d[1] + d[0] * d[0];
}

/**
 * vnorm 0x000280A0 (IOI's x87 asm): normalise in place and return the length as a float; an all-zero
 * vector is untouched. 1/len stays on the x87 stack; only the stores and the result are rounded.
 */
export function vnorm(v: Vec3): number {
  if (v[0] === 0 && v[1] === 0 && v[2] === 0) return 0;
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  const inv = 1 / len;
  v[0] = f(v[0] * inv);
  v[1] = f(v[1] * inv);
  v[2] = f(v[2] * inv);
  return f(len);
}

const PI = f(Math.PI);
const TWO_PI = f(2 * Math.PI);
const HALF_PI = f(Math.PI / 2);
const THREE_HALF_PI = f(4.71238898038469);

/** GetAngle 0x00036E30: the angle of (x, y) in [0, 2π). */
export function getAngle(x: number, y: number): number {
  if (x === 0) return y > 0 ? HALF_PI : THREE_HALF_PI;
  const a = Math.atan(y / x);
  if (x < 0) return a + PI;
  return y < 0 ? a + TWO_PI : a;
}

export const SQRT_HALF = f(Math.SQRT1_2);

/** minTransformQuat (file static 0x00189780): the shortest arc from +X to the unit vector v. */
export function minTransformQuat(v: ArrayLike<number>): Quat {
  const s = f(Math.sqrt(v[0]! + 1));
  const k = SQRT_HALF / s;
  return [0, f(-v[2]! * k), f(k * v[1]!), f(s * SQRT_HALF)];
}

/**
 * GetQuatFromAngles021 0x0018BB10: Qx(−a0) ⊗ Qy(−a1) ⊗ Qz(−a2), with the engine's rounding points
 * (C2, S2 and S1 stay unrounded; ss is rounded for w but not for x).
 */
export function quatFromAngles021(angles: ArrayLike<number>): Quat {
  const h = [angles[0]! * -0.5, angles[1]! * -0.5, angles[2]! * -0.5];
  const c2 = Math.cos(h[2]!), s2 = Math.sin(h[2]!);
  const s1 = Math.sin(h[1]!);
  const c1 = f(Math.cos(h[1]!));
  const c0 = f(Math.cos(h[0]!)), s0 = f(Math.sin(h[0]!));
  const cc = f(c1 * c2);
  const ss = s1 * s2;
  return [f(ss * c0 + cc * s0), f(c2 * s1 * c0 - s2 * c1 * s0), f(s2 * c1 * c0 + c2 * s1 * s0), f(cc * c0 - f(ss) * s0)];
}

/**
 * PositionJointQuat 0x0018B8A0: two-bone IK. `joint0` points from the upper joint to the target,
 * `length` is {|joint0|, upper, lower} and `sqrlength` their squares. Returns the upper and lower
 * bones' local rotations: the chain rests along +X, bends about Y, and `angle` twists it about X.
 */
export function positionJointQuat(angle: number, joint0: ArrayLike<number>, length: ArrayLike<number>, sqrlength: ArrayLike<number>): [Quat, Quat] {
  const l0inv = f(1 / length[0]!);
  let bend1: Quat = [0, 0, 0, 1];
  let lower: Quat = [0, 0, 0, 1];
  const max = (a: number, b: number) => (a > b ? a : b);
  if (length[1]! + length[2]! < length[0]!) {
    lower = [0, 0, 0, 1];
  } else if (length[0]! + length[1]! + length[2]! < 2 * max(length[0]!, max(length[1]!, length[2]!))) {
    lower = [0, 1, 0, 0];
  } else {
    const s = (sqrlength[1]! + sqrlength[0]! - sqrlength[2]!) * l0inv * 0.5;
    const sf = f(s);
    const ysqr = sqrlength[1]! - s * sf;
    if (ysqr < 0) {
      lower = [0, 1, 0, 0];
    } else {
      const y = f(Math.sqrt(ysqr) * SQRT_HALF);
      const l1inv = 1 / length[1]!;
      const l2inv = f(1 / length[2]!);
      const s1 = f(Math.sqrt(sf * l1inv + 1));
      const s2 = f(Math.sqrt((length[0]! - sf) * l2inv + 1));
      const y1 = (l1inv * y) / s1;
      bend1 = [0, f(y1), 0, f(s1 * SQRT_HALF)];
      const y2 = (-y * l2inv) / s2;
      const tmp: Quat = [0, f(y2), 0, f(s2 * SQRT_HALF)];
      lower = [0, f(tmp[3] * bend1[1] - tmp[1] * bend1[3]), 0, f(tmp[3] * bend1[3] + tmp[1] * bend1[1])];
    }
  }
  const mintW = f(Math.sqrt(joint0[0]! * l0inv + 1) * SQRT_HALF);
  const ms = (l0inv / mintW) * 0.5;
  const mint: Quat = [0, f(-(ms * joint0[2]!)), f(ms * joint0[1]!), mintW];
  const sn = Math.sin(angle * 0.5);
  const cn = f(Math.cos(angle * 0.5));
  const g: Quat = [f(sn * bend1[3]), f(-(cn * bend1[1])), f(-(sn * bend1[1])), cn * bend1[3]];
  const upper: Quat = [
    f(g[2] * mint[1] + g[0] * mint[3] - g[1] * mint[2]),
    f(mint[3] * g[1] + mint[1] * g[3] + mint[2] * g[0]),
    f(g[2] * mint[3] - g[0] * mint[1] + g[3] * mint[2]),
    f(g[3] * mint[3] - g[1] * mint[1] - g[2] * mint[2]),
  ];
  return [upper, lower];
}
